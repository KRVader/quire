//! Turning files, web pages, YouTube links and pasted text into plain-text sources.

use anyhow::{Context, Result, bail};
use std::path::Path;
use tokio::process::Command;

pub struct Extracted {
    pub title: String,
    pub kind: String,
    pub text: String,
}

fn tidy(s: &str) -> String {
    // normalise line endings, collapse 3+ blank lines, drop trailing spaces
    let s = s.replace("\r\n", "\n").replace('\r', "\n").replace('\u{c}', "\n\n");
    let mut out = String::with_capacity(s.len());
    let mut blank = 0;
    for line in s.lines() {
        let l = line.trim_end();
        if l.trim().is_empty() {
            blank += 1;
            if blank <= 1 {
                out.push('\n');
            }
        } else {
            blank = 0;
            out.push_str(l);
            out.push('\n');
        }
    }
    out.trim().to_string()
}

async fn run(cmd: &mut Command) -> Result<String> {
    let o = cmd.output().await.context("running helper")?;
    if !o.status.success() {
        bail!("{}", String::from_utf8_lossy(&o.stderr).lines().last().unwrap_or("helper failed").to_string());
    }
    Ok(String::from_utf8_lossy(&o.stdout).into_owned())
}

pub async fn file(name: &str, bytes: &[u8]) -> Result<Extracted> {
    let ext = Path::new(name).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    let stem = Path::new(name).file_stem().and_then(|s| s.to_str()).unwrap_or(name).replace(['_', '-'], " ");
    let tmpdir = std::env::temp_dir().join(format!("quire-in-{}", crate::store::new_id()));
    std::fs::create_dir_all(&tmpdir)?;
    let tmp = tmpdir.join(format!("in.{ext}"));
    std::fs::write(&tmp, bytes)?;
    let res = async {
        let (kind, text) = match ext.as_str() {
            "pdf" => ("pdf", run(Command::new("pdftotext").arg("-enc").arg("UTF-8").arg(&tmp).arg("-")).await?),
            "docx" | "odt" | "rtf" | "epub" | "html" | "htm" | "org" | "rst" | "pptx" => {
                let k = if ext == "htm" { "html" } else { ext.as_str() };
                (k, run(Command::new("pandoc").arg(&tmp).arg("-t").arg("plain").arg("--wrap=none")).await?)
            }
            "md" | "markdown" => ("markdown", String::from_utf8_lossy(bytes).into_owned()),
            _ => {
                let t = String::from_utf8(bytes.to_vec()).context("this file type isn't supported (not text, PDF, DOCX, EPUB, ODT, RTF or HTML)")?;
                ("text", t)
            }
        };
        Ok::<_, anyhow::Error>((kind.to_string(), text))
    }
    .await;
    std::fs::remove_dir_all(&tmpdir).ok();
    let (kind, text) = res?;
    let text = tidy(&text);
    if text.chars().filter(|c| c.is_alphanumeric()).count() < 20 {
        bail!("No readable text found in {name} (a scanned PDF needs OCR first)");
    }
    Ok(Extracted { title: stem, kind, text })
}

pub fn paste(title: &str, text: &str) -> Result<Extracted> {
    let text = tidy(text);
    if text.is_empty() {
        bail!("Nothing to add");
    }
    let title = if title.trim().is_empty() {
        let first: String = text.lines().next().unwrap_or("Pasted text").chars().take(60).collect();
        first
    } else {
        title.trim().to_string()
    };
    Ok(Extracted { title, kind: "paste".into(), text })
}

fn is_youtube(u: &str) -> bool {
    u.contains("youtube.com/") || u.contains("youtu.be/")
}

pub async fn url(http: &reqwest::Client, u: &str) -> Result<Extracted> {
    let u = u.trim();
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        bail!("Enter a full link starting with http:// or https://");
    }
    if is_youtube(u) {
        return youtube(u).await;
    }
    let resp = http
        .get(u)
        .header("User-Agent", "Mozilla/5.0 (X11; Linux x86_64) Quire/0.1")
        .send()
        .await
        .with_context(|| format!("fetching {u}"))?;
    if !resp.status().is_success() {
        bail!("{u} answered {}", resp.status());
    }
    let ctype = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let bytes = resp.bytes().await?;
    if ctype.contains("pdf") || u.to_lowercase().ends_with(".pdf") {
        let mut e = file("page.pdf", &bytes).await?;
        e.title = u.rsplit('/').next().unwrap_or(u).to_string();
        return Ok(e);
    }
    let html = String::from_utf8_lossy(&bytes).into_owned();
    let title = regex::Regex::new(r"(?is)<title[^>]*>(.*?)</title>")
        .unwrap()
        .captures(&html)
        .map(|c| html_unescape(c[1].trim()))
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| u.to_string());
    // drop scripts, styles, navigation and footers before converting
    let mut cleaned = html.clone();
    for tag in ["script", "style", "noscript", "svg", "nav", "footer", "header", "form", "aside"] {
        let re = regex::Regex::new(&format!(r"(?is)<{tag}\b.*?</{tag}\s*>")).unwrap();
        cleaned = re.replace_all(&cleaned, "").into_owned();
    }
    let text = html2text::config::plain()
        .link_footnotes(false)
        .string_from_read(cleaned.as_bytes(), 100)
        .unwrap_or_default();
    // html2text keeps link markup like [text][1]; flatten to plain words
    let text = regex::Regex::new(r"\[([^\]]*)\]\[\d+\]").unwrap().replace_all(&text, "$1");
    let text = tidy(&text);
    if text.len() < 200 {
        bail!("That page had almost no readable text (it may need JavaScript or a login)");
    }
    Ok(Extracted { title, kind: "url".into(), text })
}

fn html_unescape(s: &str) -> String {
    s.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&#x27;", "'")
}

async fn youtube(u: &str) -> Result<Extracted> {
    let dir = std::env::temp_dir().join(format!("quire-yt-{}", crate::store::new_id()));
    std::fs::create_dir_all(&dir)?;
    let out = run(Command::new("yt-dlp")
        .args(["--skip-download", "--no-playlist", "--write-subs", "--write-auto-subs"])
        .args(["--sub-langs", "en.*,en", "--sub-format", "vtt", "--print", "title", "--no-simulate"])
        .arg("-o")
        .arg(dir.join("sub"))
        .arg(u))
    .await;
    let title = match out {
        Ok(t) => t.lines().next().unwrap_or("YouTube video").to_string(),
        Err(e) => {
            std::fs::remove_dir_all(&dir).ok();
            bail!("yt-dlp couldn't read that video: {e}");
        }
    };
    let vtt = std::fs::read_dir(&dir)?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "vtt"))
        .min_by_key(|p| p.to_string_lossy().contains("orig") as u8); // prefer plain "en"
    let text = match vtt {
        Some(p) => vtt_text(&std::fs::read_to_string(p)?),
        None => String::new(),
    };
    std::fs::remove_dir_all(&dir).ok();
    if text.len() < 50 {
        bail!("That video has no English captions to read");
    }
    Ok(Extracted { title, kind: "youtube".into(), text })
}

/// Turn auto-captions (which repeat each line as it scrolls) into paragraphs.
fn vtt_text(v: &str) -> String {
    let tag = regex::Regex::new(r"<[^>]+>").unwrap();
    let mut lines: Vec<String> = Vec::new();
    for l in v.lines() {
        let l = l.trim();
        if l.is_empty() || l.contains("-->") || l.starts_with("WEBVTT") || l.starts_with("Kind:") || l.starts_with("Language:") || l.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let t = html_unescape(&tag.replace_all(l, "")).trim().to_string();
        if t.is_empty() || lines.last() == Some(&t) {
            continue;
        }
        lines.push(t);
    }
    // group into ~8-line paragraphs
    lines.chunks(8).map(|c| c.join(" ")).collect::<Vec<_>>().join("\n\n")
}
