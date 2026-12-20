//! Voices from the local Voxwave install (~/.local/share/codex-voice):
//!  - chatterbox: Chatterbox Turbo via its unix-socket server (voxwave-chatter.sock)
//!  - kokoro / pocket: Voxwave's renderer scripts, exporting a WAV
//! Everything comes back as mono f32 at 24 kHz.

use anyhow::{Context, Result, anyhow, bail};
use serde::Serialize;
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

pub const RATE: u32 = 24000;

static LOCK: Mutex<()> = Mutex::const_new(());

fn base() -> PathBuf {
    std::env::var_os("QUIRE_VOICE_HOME").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".local/share/codex-voice")
    })
}

fn sock() -> PathBuf {
    PathBuf::from(std::env::var("XDG_RUNTIME_DIR").unwrap_or_else(|_| "/tmp".into())).join("voxwave-chatter.sock")
}

#[derive(Serialize, Clone)]
pub struct Voice {
    pub id: String,
    pub engine: String,
    pub name: String,
    pub label: String,
}

fn pretty(name: &str) -> String {
    name.split('_')
        .map(|w| {
            let mut c = w.chars();
            c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn voices() -> Vec<Voice> {
    let b = base();
    let mut out = Vec::new();
    let mut add = |engine: &str, name: String, label: String| {
        out.push(Voice { id: format!("{engine}:{name}"), engine: engine.into(), name, label });
    };
    // Chatterbox Turbo reference voices
    if let Ok(rd) = std::fs::read_dir(b.join("chatterbox/voices")) {
        let mut v: Vec<String> = rd
            .flatten()
            .filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".wav")).map(str::to_string))
            .collect();
        v.sort();
        for n in v {
            let l = format!("{} · Chatterbox Turbo", pretty(&n));
            add("chatterbox", n, l);
        }
        add("chatterbox", "default".into(), "Default · Chatterbox Turbo".into());
    }
    // Kokoro: voice names live inside voices-v1.0.bin (an npz/zip of NAME.npy)
    if let Ok(bytes) = std::fs::read(b.join("voices-v1.0.bin")) {
        let re = regex::bytes::Regex::new(r"([abefhijpz][fm]_[a-z]+)\.npy").unwrap();
        let mut v: Vec<String> = re
            .captures_iter(&bytes)
            .filter_map(|c| std::str::from_utf8(&c[1]).ok().map(str::to_string))
            .filter(|n| n.starts_with('a') || n.starts_with('b')) // English voices
            .collect();
        v.sort();
        v.dedup();
        for n in v {
            let accent = if n.starts_with('b') { "British" } else { "American" };
            let l = format!("{} · Kokoro ({accent})", pretty(&n[3..]));
            add("kokoro", n, l);
        }
    }
    // Pocket TTS
    if let Ok(rd) = std::fs::read_dir(b.join("pocket/languages/english/embeddings")) {
        let mut v: Vec<String> = rd
            .flatten()
            .filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".safetensors")).map(str::to_string))
            .collect();
        v.sort();
        for n in v {
            let l = format!("{} · Pocket", pretty(&n));
            add("pocket", n, l);
        }
    }
    out
}

/// Split into sentence-sized pieces (Chatterbox sounds best with whole sentences, ≤300 chars).
fn pieces(text: &str, max: usize) -> Vec<String> {
    let re = regex::Regex::new(r"(?s)(.+?[.!?…]+[\x22')\]]*)(\s+|$)|(.+?)$").unwrap();
    let mut out = Vec::new();
    for para in text.split('\n') {
        for cap in re.captures_iter(para) {
            let s = cap.get(1).or(cap.get(3)).map(|m| m.as_str().trim()).unwrap_or("");
            if !s.chars().any(|c| c.is_alphanumeric()) {
                continue;
            }
            if s.len() <= max {
                out.push(s.to_string());
            } else {
                let mut cur = String::new();
                for w in s.split_whitespace() {
                    if cur.len() + w.len() + 1 > max && !cur.is_empty() {
                        out.push(std::mem::take(&mut cur));
                    }
                    if !cur.is_empty() {
                        cur.push(' ');
                    }
                    cur.push_str(w);
                }
                if !cur.is_empty() {
                    out.push(cur);
                }
            }
        }
    }
    out
}

/// Strip markdown and citation markers so they aren't read aloud.
pub fn speakable(text: &str) -> String {
    let t = regex::Regex::new(r"\[\d+(?:\s*[,–-]\s*\d+)*\]").unwrap().replace_all(text, "");
    let t = regex::Regex::new(r"https?://\S+").unwrap().replace_all(&t, "");
    let t = regex::Regex::new(r"\[([^\]]+)\]\([^)]*\)").unwrap().replace_all(&t, "$1");
    let t = regex::Regex::new(r"[*#`|>_]+").unwrap().replace_all(&t, "");
    regex::Regex::new(r"[ \t]+").unwrap().replace_all(&t, " ").trim().to_string()
}

pub async fn synth(voice_id: &str, text: &str) -> Result<Vec<f32>> {
    let text = speakable(text);
    if !text.chars().any(|c| c.is_alphanumeric()) {
        return Ok(Vec::new());
    }
    let (engine, name) = voice_id.split_once(':').unwrap_or(("chatterbox", voice_id));
    let _g = LOCK.lock().await; // one synthesis at a time: they share the GPU/CPU
    match engine {
        "chatterbox" => match chatterbox(name, &text).await {
            Ok(a) => Ok(a),
            Err(e) => {
                eprintln!("quire: chatterbox failed ({e}); using Pocket instead");
                renderer("pocket", "alba", &text).await
            }
        },
        "kokoro" | "pocket" => renderer(engine, name, &text).await,
        other => bail!("unknown voice engine {other}"),
    }
}

async fn connect() -> Result<tokio::net::UnixStream> {
    if let Ok(s) = tokio::net::UnixStream::connect(sock()).await {
        return Ok(s);
    }
    let b = base();
    let py = b.join("chatter-env/bin/python");
    if !py.exists() {
        bail!("Chatterbox is not installed at {}", b.display());
    }
    let state = PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".local/state");
    std::fs::create_dir_all(&state).ok();
    let log = std::fs::OpenOptions::new().create(true).append(true).open(state.join("voxwave-chatter.log"))?;
    let mut cmd = std::process::Command::new(py);
    cmd.arg(b.join("chatter-server.py"))
        .stdin(std::process::Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log);
    // own session, so it outlives Quire like it does for Voxwave; it exits on its own when idle
    use std::os::unix::process::CommandExt;
    cmd.process_group(0);
    let mut child = cmd.spawn().context("starting chatter-server.py")?;
    for _ in 0..900 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        if let Ok(Some(st)) = child.try_wait() {
            bail!("Chatterbox server exited ({st}); see ~/.local/state/voxwave-chatter.log");
        }
        if let Ok(s) = tokio::net::UnixStream::connect(sock()).await {
            return Ok(s);
        }
    }
    bail!("Chatterbox server did not start in 3 minutes")
}

async fn chatterbox(voice: &str, text: &str) -> Result<Vec<f32>> {
    let mut s = connect().await?;
    let mut all = Vec::new();
    for p in pieces(text, 300) {
        let line = serde_json::json!({"text": p, "voice": voice}).to_string() + "\n";
        s.write_all(line.as_bytes()).await?;
        let mut len = [0u8; 8];
        s.read_exact(&mut len).await?;
        let n = u64::from_le_bytes(len) as usize;
        if n == 0 {
            let mut err = Vec::new();
            let mut b = [0u8; 1];
            while s.read(&mut b).await? == 1 && b[0] != b'\n' {
                err.push(b[0]);
            }
            bail!("{}", String::from_utf8_lossy(&err));
        }
        let mut buf = vec![0u8; n];
        s.read_exact(&mut buf).await?;
        all.extend(buf.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])));
        all.extend(std::iter::repeat_n(0.0, (RATE as usize) * 12 / 100)); // short breath between sentences
    }
    Ok(all)
}

async fn renderer(engine: &str, name: &str, text: &str) -> Result<Vec<f32>> {
    let b = base();
    let (py, script) = match engine {
        "kokoro" => (b.join("env/bin/python"), b.join("render.py")),
        _ => (b.join("neural-env/bin/python"), b.join("neural-render.py")),
    };
    if !py.exists() {
        bail!("{engine} is not installed at {}", b.display());
    }
    let out = std::env::temp_dir().join(format!("quire-{}.wav", crate::store::new_id()));
    let cfg = serde_json::json!({
        "text": text, "model": engine, "voice": name, "pocket": name, "super3": "F1",
        "speed": 100, "volume": 100, "gap": 120, "ratio": 35, "mix": null,
        "export": out.to_string_lossy(),
    });
    let mut child = tokio::process::Command::new(py)
        .arg(script)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()?;
    child.stdin.take().unwrap().write_all(cfg.to_string().as_bytes()).await?;
    let o = child.wait_with_output().await?;
    if !o.status.success() {
        let e = String::from_utf8_lossy(&o.stderr);
        bail!("{engine} renderer failed: {}", e.lines().last().unwrap_or(""));
    }
    let r = read_wav(&out);
    std::fs::remove_file(&out).ok();
    r
}

fn read_wav(p: &std::path::Path) -> Result<Vec<f32>> {
    let mut r = hound::WavReader::open(p).map_err(|e| anyhow!("reading {}: {e}", p.display()))?;
    let spec = r.spec();
    let ch = spec.channels.max(1) as usize;
    let raw: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Int => r.samples::<i32>().filter_map(|s| s.ok()).map(|s| s as f32 / (1i64 << (spec.bits_per_sample - 1)) as f32).collect(),
        hound::SampleFormat::Float => r.samples::<f32>().filter_map(|s| s.ok()).collect(),
    };
    let mono: Vec<f32> = raw.chunks(ch).map(|f| f.iter().sum::<f32>() / ch as f32).collect();
    Ok(resample(&mono, spec.sample_rate, RATE))
}

fn resample(a: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || a.is_empty() {
        return a.to_vec();
    }
    let n = (a.len() as u64 * to as u64 / from as u64) as usize;
    (0..n)
        .map(|i| {
            let x = i as f64 * from as f64 / to as f64;
            let j = x.floor() as usize;
            let f = (x - j as f64) as f32;
            let p = a[j.min(a.len() - 1)];
            let q = a[(j + 1).min(a.len() - 1)];
            p + (q - p) * f
        })
        .collect()
}

pub fn write_wav(p: &std::path::Path, samples: &[f32]) -> Result<()> {
    let spec = hound::WavSpec { channels: 1, sample_rate: RATE, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
    let mut w = hound::WavWriter::create(p, spec)?;
    for s in samples {
        w.write_sample((s.clamp(-1.0, 1.0) * 32767.0) as i16)?;
    }
    w.finalize()?;
    Ok(())
}

/// Join segment files into one WAV (for download / scrubbing the full episode).
pub fn concat(files: &[PathBuf], gap_ms: u32, out: &std::path::Path) -> Result<()> {
    let mut all = Vec::new();
    for f in files {
        all.extend(read_wav(f)?);
        all.extend(std::iter::repeat_n(0.0, (RATE * gap_ms / 1000) as usize));
    }
    write_wav(out, &all)
}

pub fn wav_bytes(samples: &[f32]) -> Result<Vec<u8>> {
    let spec = hound::WavSpec { channels: 1, sample_rate: RATE, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
    let mut cur = std::io::Cursor::new(Vec::new());
    {
        let mut w = hound::WavWriter::new(&mut cur, spec)?;
        for s in samples {
            w.write_sample((s.clamp(-1.0, 1.0) * 32767.0) as i16)?;
        }
        w.finalize()?;
    }
    Ok(cur.into_inner())
}

#[cfg(test)]
mod tests {
    #[test]
    fn splits_sentences() {
        let p = super::pieces("Hello there. How are you? Fine!\nNext line", 300);
        assert_eq!(p, vec!["Hello there.", "How are you?", "Fine!", "Next line"]);
        assert_eq!(super::speakable("A **bold** claim [1, 2]."), "A bold claim .");
    }
}
