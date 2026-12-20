//! Background jobs (Studio outputs, source guides, notebook overview, call-ins) and their prompts.
//! Every output uses a line-based format so the UI can render it live while it streams.

use crate::App;
use crate::llm::{self, msg};
use crate::retrieve;
use crate::store::{self, Output, Segment};
use crate::tts;
use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, watch};

pub struct Job {
    pub events: Mutex<Vec<Value>>,
    pub ver: watch::Sender<u64>,
    pub done: AtomicBool,
    pub cancel: AtomicBool,
}

impl Job {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { events: Mutex::new(Vec::new()), ver: watch::channel(0).0, done: AtomicBool::new(false), cancel: AtomicBool::new(false) })
    }
    pub fn emit(&self, v: Value) {
        self.events.lock().unwrap().push(v);
        self.ver.send_modify(|x| *x += 1);
    }
    pub fn finish(&self, v: Value) {
        self.emit(v);
        self.done.store(true, Ordering::SeqCst);
        self.ver.send_modify(|x| *x += 1);
    }
    pub fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }
}

pub fn spawn_job(app: &Arc<App>) -> (String, Arc<Job>) {
    let id = store::new_id();
    let job = Job::new();
    app.jobs.lock().unwrap().insert(id.clone(), job.clone());
    (id, job)
}

const SYSTEM: &str = "You are Quire, a research assistant that works only from the user's sources. \
Be accurate and specific; never invent facts that are not in the sources. Write in clear, natural English.";

/// Budget of source characters per prompt (about 15k tokens).
const BUDGET: usize = 60_000;

/// Gather enabled sources' chunks (or the given ids) for a notebook.
pub fn notebook_chunks(app: &App, nb: &str, only: Option<&[String]>) -> (Vec<retrieve::Chunk>, String) {
    let st = app.store.lock().unwrap();
    let Some(book) = st.books.get(nb) else { return (vec![], String::new()) };
    let mut out = Vec::new();
    for s in &book.sources {
        let wanted = match only {
            Some(ids) => ids.contains(&s.id),
            None => s.enabled,
        };
        if wanted {
            out.extend(retrieve::chunk(&s.id, &s.title, &st.source_text(nb, &s.id)));
        }
    }
    (out, book.title.clone())
}

fn first_name(voice_id: &str) -> String {
    let n = voice_id.split_once(':').map(|x| x.1).unwrap_or(voice_id);
    let n = n.split('_').next().unwrap_or(n);
    // kokoro ids look like af_heart → "Heart"
    let n = if n.len() == 2 && voice_id.starts_with("kokoro") { voice_id.rsplit('_').next().unwrap_or(n) } else { n };
    if n == "default" {
        return "Alex".into();
    }
    let mut c = n.chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

fn opt<'a>(o: &'a Value, k: &str, d: &'a str) -> &'a str {
    o.get(k).and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()).unwrap_or(d)
}

fn focus_line(o: &Value) -> String {
    match o.get("prompt").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => format!("\nThe user's instructions for this output (follow them closely): {p}\n"),
        None => String::new(),
    }
}

/// Build the prompt for a Studio output kind.
pub fn studio_prompt(kind: &str, o: &Value, sources: &str, a: &str, b: &str) -> (String, f32, u32) {
    let focus = focus_line(o);
    let len = opt(o, "length", "default");
    match kind {
        "audio" => {
            let format = opt(o, "format", "deep_dive");
            let lines = match (format, len) {
                ("brief", _) => 10,
                (_, "short") => 18,
                (_, "long") => 70,
                _ => 38,
            };
            let style = match format {
                "brief" => format!("A short solo briefing by {a}: a crisp, spoken summary of the core ideas in under two minutes. Only speaker A talks."),
                "critique" => format!("An expert critique: {a} and {b} review the material constructively — what is strong, what is weak or missing, and how it could be improved."),
                "debate" => format!("A thoughtful debate: {a} argues for one side of the central question in the sources and {b} argues the other side; they challenge each other respectfully and end by naming where they agree."),
                _ => format!("A lively deep-dive conversation between two podcast hosts, {a} and {b}. They unpack the material, connect ideas, use analogies and concrete examples, react to each other (\"Right,\" \"Wait, so...\"), and make it engaging for a curious listener."),
            };
            (
                format!(
                    "Write the script for an audio overview of the sources below.\n{style}\n{focus}\n\
FORMAT — follow exactly. First line: TITLE: <a catchy episode title>\n\
Then one line per turn, each starting with the speaker letter and a colon:\n\
A: <what {a} says>\nB: <what {b} says>\n\
Rules: about {lines} turns. Each turn is 1-4 spoken sentences. No stage directions, no sound effects, no markdown, no lists, no citations. \
Write numbers and symbols the way they are spoken. Start with a warm, natural hook that welcomes listeners (don't name the show); end with a takeaway and a goodbye.\n\n\
SOURCES:\n{sources}"
                ),
                0.85,
                6000,
            )
        }
        "video" => (
            format!(
                "Create a narrated explainer video (a slideshow with voice-over) about the sources below.{focus}\n\
FORMAT — follow exactly. First line: TITLE: <video title>\nThen for each of 6-9 slides:\n\
## <slide headline>\n- <short bullet, max 8 words>\n- <short bullet>\n- <short bullet>\nNARRATION: <2-4 spoken sentences the narrator says while this slide is shown>\n\n\
The first slide introduces the topic; the last one sums up. No other text.\n\nSOURCES:\n{sources}"
            ),
            0.6,
            4000,
        ),
        "slides" => (
            format!(
                "Create a presentation slide deck from the sources below.{focus}\n\
FORMAT — follow exactly. First line: TITLE: <deck title>\nThen for each of {} slides:\n\
## <slide headline>\n- <bullet, max 14 words>\n- <bullet>\n- <bullet>\nNOTES: <one or two sentences of speaker notes>\n\n\
Slide 1 is a title slide with a one-line subtitle as its only bullet. End with a summary slide. No other text.\n\nSOURCES:\n{sources}",
                if len == "short" { "5-6" } else if len == "long" { "14-18" } else { "9-12" }
            ),
            0.5,
            5000,
        ),
        "mindmap" => (
            format!(
                "Build a mind map of the sources below.{focus}\n\
FORMAT — follow exactly. First line: TITLE: <central topic, 2-5 words>\nThen an indented outline using \"- \" bullets and two spaces per level:\n\
- <main branch>\n  - <sub-topic>\n    - <detail>\n\
Use 4-7 main branches, 2-5 sub-topics each, and details only where useful. Each node is 1-6 words. No other text.\n\nSOURCES:\n{sources}"
            ),
            0.4,
            2500,
        ),
        "flashcards" => {
            let n = o.get("count").and_then(|v| v.as_u64()).unwrap_or(15);
            let diff = opt(o, "difficulty", "medium");
            (
                format!(
                    "Make {n} flashcards ({diff} difficulty) that test understanding of the sources below.{focus}\n\
FORMAT — follow exactly. First line: TITLE: <deck name>\nThen each card as two lines and a blank line:\nQ: <question or term>\nA: <concise answer, 1-2 sentences>\n\nNo other text.\n\nSOURCES:\n{sources}"
                ),
                0.5,
                3000,
            )
        }
        "quiz" => {
            let n = o.get("count").and_then(|v| v.as_u64()).unwrap_or(10);
            let diff = opt(o, "difficulty", "medium");
            (
                format!(
                    "Write a {n}-question multiple-choice quiz ({diff} difficulty) on the sources below.{focus}\n\
FORMAT — follow exactly. First line: TITLE: <quiz name>\nThen each question:\nQ: <question>\nA) <option>\nB) <option>\nC) <option>\nD) <option>\nANSWER: <letter>\nWHY: <one-sentence explanation from the sources>\n\n\
Make wrong options plausible. No other text.\n\nSOURCES:\n{sources}"
                ),
                0.5,
                4000,
            )
        }
        "table" => (
            format!(
                "Extract the key structured information from the sources below into one data table.{focus}\n\
Choose 3-7 useful columns (entities, dates, figures, attributes…) and as many rows as the sources support.\n\
FORMAT — follow exactly. First line: TITLE: <table name>\nThen a markdown table (header row, separator row, data rows). After the table, one line: NOTE: <one sentence on what the table shows>. No other text.\n\nSOURCES:\n{sources}"
            ),
            0.3,
            4000,
        ),
        "infographic" => (
            format!(
                "Design the content of a one-page infographic about the sources below.{focus}\n\
FORMAT — follow exactly, one item per line:\nTITLE: <headline>\nSUBTITLE: <one-line framing>\n\
STAT: <big number or short figure> | <what it means, max 10 words>   (3-4 STAT lines, each on its own line, using real figures from the sources)\n\
POINT: <icon emoji> | <heading, 2-4 words> | <one sentence>   (4-6 POINT lines, each on its own line)\n\
STEP: <short step or milestone>   (3-6 of these, if there is a process or timeline; otherwise skip)\n\
QUOTE: <a striking sentence from or about the sources>\nTAKEAWAY: <one-sentence conclusion>\nNo other text.\n\nSOURCES:\n{sources}"
            ),
            0.5,
            2000,
        ),
        _ => {
            // reports
            let style = opt(o, "style", "briefing");
            let what = match style {
                "study_guide" => "a study guide: key concepts with short explanations, a glossary of key terms, 5 short-answer questions with an answer key, and 3 essay questions",
                "faq" => "an FAQ: 8-12 of the questions a reader would most likely ask, each answered from the sources",
                "blog" => "an engaging blog post with a strong title, a hook, clear sections with headings, and a conclusion",
                "timeline" => "a timeline of the main events in date order, followed by a cast of characters (people and organisations with one-line descriptions)",
                "custom" => "the report the user describes below",
                _ => "a briefing document: an executive summary, then the main themes and most important ideas and facts with brief quotes, then implications or open questions",
            };
            (
                format!(
                    "Write {what}, based on the sources below.{focus}\n\
First line: TITLE: <title>\nThen the document in Markdown (headings, bullets, bold for key terms; tables where they help). No preamble.\n\nSOURCES:\n{sources}"
                ),
                0.5,
                5000,
            )
        }
    }
}

fn update_output(app: &App, nb: &str, oid: &str, f: impl FnOnce(&mut Output)) {
    let mut st = app.store.lock().unwrap();
    if let Some(o) = st.books.get_mut(nb).and_then(|b| b.outputs.iter_mut().find(|o| o.id == oid)) {
        f(o);
    }
    st.save(nb).ok();
}

/// Strip "TITLE:" from a finished line, returning it.
fn title_of(line: &str) -> Option<String> {
    line.trim().strip_prefix("TITLE:").map(|t| t.trim().trim_matches(['"', '*']).to_string()).filter(|t| !t.is_empty())
}

pub async fn run_studio(app: Arc<App>, job: Arc<Job>, nb: String, oid: String, kind: String, options: Value) {
    let r = studio_inner(&app, &job, &nb, &oid, &kind, &options).await;
    match r {
        Ok(()) => {
            update_output(&app, &nb, &oid, |o| o.status = "ready".into());
            job.finish(json!({"t":"done"}));
        }
        Err(e) => {
            let m = e.to_string();
            update_output(&app, &nb, &oid, |o| {
                o.status = "error".into();
                o.error = m.clone();
            });
            job.finish(json!({"t":"error","msg": m}));
        }
    }
}

async fn studio_inner(app: &Arc<App>, job: &Arc<Job>, nb: &str, oid: &str, kind: &str, o: &Value) -> Result<()> {
    let settings = app.settings.read().unwrap().clone();
    let voice_a = opt(o, "voice_a", &settings.host_a).to_string();
    let voice_b = opt(o, "voice_b", &settings.host_b).to_string();
    let narrator = opt(o, "narrator", &settings.narrator).to_string();
    let (a, b) = (first_name(&voice_a), {
        let n = first_name(&voice_b);
        if n == first_name(&voice_a) { "Sam".to_string() } else { n }
    });
    let only: Option<Vec<String>> = o.get("sources").and_then(|v| serde_json::from_value(v.clone()).ok()).filter(|v: &Vec<String>| !v.is_empty());
    let (chunks, _) = notebook_chunks(app, nb, only.as_deref());
    if chunks.is_empty() {
        bail!("Select at least one source first");
    }
    let sources = retrieve::plain_block(&retrieve::select(&chunks, None, BUDGET));
    let (prompt, temp, max) = studio_prompt(kind, o, &sources, &a, &b);
    job.emit(json!({"t":"status","msg":"Writing…"}));
    let mut rx = llm::stream(app.http.clone(), &settings, vec![msg("system", SYSTEM), msg("user", prompt)], temp, max);

    // Speech pipeline for audio/video: lines go to a TTS worker while the model keeps writing.
    let speak = kind == "audio" || kind == "video";
    let (tx_line, rx_line) = mpsc::unbounded_channel::<(String, String, usize)>();
    let worker = if speak {
        let media = app.store.lock().unwrap().media_dir(nb, oid);
        std::fs::create_dir_all(&media)?;
        Some(tokio::spawn(tts_worker(app.clone(), job.clone(), nb.to_string(), oid.to_string(), media, rx_line, voice_a.clone(), voice_b.clone(), narrator.clone())))
    } else {
        drop(rx_line);
        None
    };

    let mut text = String::new();
    let mut line_buf = String::new();
    let mut slide = 0usize;
    let mut last_save = std::time::Instant::now();
    let mut handle_line = |line: &str, text_so_far: &str| {
        if let Some(t) = title_of(line) {
            update_output(app, nb, oid, |o| o.title = t.clone());
            job.emit(json!({"t":"title","title": t}));
        }
        if !speak {
            return;
        }
        let l = line.trim();
        if kind == "audio" {
            let (who, said) = if let Some(s) = l.strip_prefix("A:") {
                ("A", s)
            } else if let Some(s) = l.strip_prefix("B:") {
                ("B", s)
            } else if let Some(s) = l.strip_prefix(&format!("{a}:")) {
                ("A", s)
            } else if let Some(s) = l.strip_prefix(&format!("{b}:")) {
                ("B", s)
            } else {
                return;
            };
            let said = said.trim().trim_start_matches("**").trim();
            // a Brief has one host, whatever letter the model used
            let who = if opt(o, "format", "") == "brief" { "A" } else { who };
            if !said.is_empty() {
                let _ = tx_line.send((who.into(), said.into(), 0));
            }
        } else {
            if l.starts_with('#') {
                slide += 1;
            } else if slide == 0 && (l.starts_with('-') || l.starts_with('*') || l.starts_with("NARRATION:") || l.starts_with("NOTES:")) {
                slide = 1; // content before the first heading is an implicit title slide
            }
            if let Some(n) = l.strip_prefix("NARRATION:") {
                let _ = tx_line.send(("N".into(), n.trim().into(), slide.max(1)));
            }
        }
        let _ = text_so_far;
    };
    while let Some(d) = rx.recv().await {
        if job.cancelled() {
            bail!("Stopped");
        }
        let d = d?;
        text.push_str(&d);
        line_buf.push_str(&d);
        job.emit(json!({"t":"delta","text": d}));
        while let Some(nl) = line_buf.find('\n') {
            let line: String = line_buf.drain(..=nl).collect();
            handle_line(&line, &text);
        }
        if last_save.elapsed().as_secs() >= 3 {
            let t = text.clone();
            update_output(app, nb, oid, |o| o.text = t);
            last_save = std::time::Instant::now();
        }
    }
    if !line_buf.trim().is_empty() {
        let l = std::mem::take(&mut line_buf);
        handle_line(&l, &text);
    }
    drop(handle_line);
    drop(tx_line);
    let t = text.clone();
    update_output(app, nb, oid, |o| o.text = t);
    if text.trim().is_empty() {
        bail!("The model returned nothing");
    }
    if let Some(w) = worker {
        job.emit(json!({"t":"status","msg":"Finishing the voices…"}));
        w.await??;
        // stitch the whole episode for download / seeking
        let (media, files) = {
            let st = app.store.lock().unwrap();
            let media = st.media_dir(nb, oid);
            let files: Vec<_> = st
                .books
                .get(nb)
                .and_then(|b| b.outputs.iter().find(|o| o.id == oid))
                .map(|o| o.segments.iter().map(|s| media.join(&s.file)).collect())
                .unwrap_or_default();
            (media, files)
        };
        if files.is_empty() {
            bail!("The script had no spoken lines");
        }
        let out = media.join("full.wav");
        tokio::task::spawn_blocking(move || tts::concat(&files, 0, &out)).await??;
        job.emit(json!({"t":"full","file":"full.wav"}));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn overview_with_or_without_labels() {
        let (e, t, s, q) = super::parse_overview("🧬 **Tardigrades: Survivors**\n\nThey are tiny [x]. Very tough.\n\n**QUESTIONS:**\n- How?\n- Why?\n- When?\n- Extra?\n\n**SOURCES:** wiki");
        assert_eq!(e.as_deref(), Some("🧬"));
        assert_eq!(t.as_deref(), Some("Tardigrades: Survivors"));
        assert_eq!(s, "They are tiny [x]. Very tough.");
        assert_eq!(q, vec!["How?", "Why?", "When?"]);
        let (e, t, s, q) = super::parse_overview("EMOJI: 🚀\nTITLE: Rockets\nSUMMARY: Big **ones**.\nQUESTIONS:\n- A?");
        assert_eq!((e.as_deref(), t.as_deref(), s.as_str(), q.len()), (Some("🚀"), Some("Rockets"), "Big **ones**.", 1));
    }
}

#[allow(clippy::too_many_arguments)]
async fn tts_worker(
    app: Arc<App>,
    job: Arc<Job>,
    nb: String,
    oid: String,
    media: std::path::PathBuf,
    mut rx: mpsc::UnboundedReceiver<(String, String, usize)>,
    voice_a: String,
    voice_b: String,
    narrator: String,
) -> Result<()> {
    let mut index = 0usize;
    while let Some((who, said, slide)) = rx.recv().await {
        if job.cancelled() {
            bail!("Stopped");
        }
        let voice = match who.as_str() {
            "A" => &voice_a,
            "B" => &voice_b,
            _ => &narrator,
        };
        let mut samples = tts::synth(voice, &said).await?;
        // a little air after each turn
        samples.extend(std::iter::repeat_n(0.0, (tts::RATE as usize) * 25 / 100));
        let file = format!("{index:03}.wav");
        let path = media.join(&file);
        let secs = samples.len() as f32 / tts::RATE as f32;
        tokio::task::spawn_blocking(move || tts::write_wav(&path, &samples)).await??;
        let seg = Segment { index, speaker: who, text: said, file, seconds: secs, slide };
        update_output(&app, &nb, &oid, |o| o.segments.push(seg.clone()));
        job.emit(json!({"t":"segment","segment": seg}));
        index += 1;
    }
    Ok(())
}

/// A listener "calls in" during an audio overview: the hosts answer, then hand back.
pub async fn run_join(app: Arc<App>, job: Arc<Job>, nb: String, oid: String, question: String, at: usize) {
    let r: Result<()> = async {
        let settings = app.settings.read().unwrap().clone();
        let (out, media) = {
            let st = app.store.lock().unwrap();
            let o = st.books.get(&nb).and_then(|b| b.outputs.iter().find(|o| o.id == oid)).cloned();
            (o, st.media_dir(&nb, &oid))
        };
        let Some(out) = out else { bail!("That overview no longer exists") };
        let voice_a = opt(&out.options, "voice_a", &settings.host_a).to_string();
        let voice_b = opt(&out.options, "voice_b", &settings.host_b).to_string();
        let (a, b) = (first_name(&voice_a), first_name(&voice_b));
        let so_far: String = out
            .segments
            .iter()
            .take(at + 1)
            .map(|s| format!("{}: {}", if s.speaker == "A" { &a } else { &b }, s.text))
            .collect::<Vec<_>>()
            .join("\n");
        let (chunks, _) = notebook_chunks(&app, &nb, None);
        let ctx = retrieve::plain_block(&retrieve::select(&chunks, Some(&question), 24_000));
        let solo = opt(&out.options, "format", "") == "brief";
        let prompt = format!(
            "You are writing a live moment in a podcast. The hosts are {a} (speaker A){}.\n\
A listener just joined the show and asked: \"{question}\"\n\
Write the hosts' reply: they acknowledge the listener warmly, answer the question accurately from the sources in 3-6 short turns, and finish by smoothly steering back to where they were.\n\
FORMAT: one line per turn, starting with A: or B:. Spoken sentences only, no markdown.\n\n\
CONVERSATION SO FAR (most recent last):\n{}\n\nSOURCES:\n{ctx}",
            if solo { String::new() } else { format!(" and {b} (speaker B)") },
            so_far.chars().rev().take(6000).collect::<String>().chars().rev().collect::<String>()
        );
        let mut rx = llm::stream(app.http.clone(), &settings, vec![msg("system", SYSTEM), msg("user", prompt)], 0.7, 900);
        let mut buf = String::new();
        let mut lines = Vec::new();
        let take = |l: &str, lines: &mut Vec<(String, String)>| {
            let l = l.trim();
            let (who, s) = if let Some(s) = l.strip_prefix("A:") { ("A", s) } else if let Some(s) = l.strip_prefix("B:") { ("B", s) } else { return };
            if !s.trim().is_empty() {
                lines.push((if solo { "A".into() } else { who.to_string() }, s.trim().to_string()));
            }
        };
        let mut done_idx = 0usize;
        let tag = store::new_id();
        loop {
            let d = rx.recv().await;
            let finished = d.is_none();
            if let Some(d) = d {
                let d = d?;
                buf.push_str(&d);
                job.emit(json!({"t":"delta","text": d}));
                while let Some(nl) = buf.find('\n') {
                    let line: String = buf.drain(..=nl).collect();
                    take(&line, &mut lines);
                }
            } else if !buf.trim().is_empty() {
                let l = std::mem::take(&mut buf);
                take(&l, &mut lines);
            }
            // speak every complete line right away
            while done_idx < lines.len() {
                if job.cancelled() {
                    bail!("Stopped");
                }
                let (who, said) = lines[done_idx].clone();
                let voice = if who == "A" { &voice_a } else { &voice_b };
                let mut samples = tts::synth(voice, &said).await?;
                samples.extend(std::iter::repeat_n(0.0, (tts::RATE as usize) / 4));
                let file = format!("join-{tag}-{done_idx:02}.wav");
                let path = media.join(&file);
                let secs = samples.len() as f32 / tts::RATE as f32;
                tokio::task::spawn_blocking(move || tts::write_wav(&path, &samples)).await??;
                job.emit(json!({"t":"segment","segment": Segment { index: done_idx, speaker: who, text: said, file, seconds: secs, slide: 0 }}));
                done_idx += 1;
            }
            if finished {
                break;
            }
        }
        Ok(())
    }
    .await;
    match r {
        Ok(()) => job.finish(json!({"t":"done"})),
        Err(e) => job.finish(json!({"t":"error","msg": e.to_string()})),
    }
}

/// Source guide: a short summary and key topics for one source.
pub async fn run_guide(app: Arc<App>, job: Arc<Job>, nb: String, sid: String) {
    let r: Result<()> = async {
        let settings = app.settings.read().unwrap().clone();
        let (chunks, _) = notebook_chunks(&app, &nb, Some(std::slice::from_ref(&sid)));
        let text = retrieve::plain_block(&retrieve::select(&chunks, None, 24_000));
        let prompt = format!(
            "Read this source and write a source guide.\nFORMAT — exactly:\nSUMMARY: <3-4 sentence summary of what the source covers and its main points>\nTOPICS: <5-8 key topics, each 1-3 words, separated by semicolons>\n\nSOURCE:\n{text}"
        );
        let out = llm::complete(app.http.clone(), &settings, vec![msg("system", SYSTEM), msg("user", prompt)], 0.3, 500).await?;
        let summary = out.lines().find_map(|l| l.trim().strip_prefix("SUMMARY:")).unwrap_or(out.trim()).trim().to_string();
        let topics: Vec<String> = out
            .lines()
            .find_map(|l| l.trim().strip_prefix("TOPICS:"))
            .map(|t| t.split([';', ',']).map(|s| s.trim().trim_end_matches('.').to_string()).filter(|s| !s.is_empty()).take(8).collect())
            .unwrap_or_default();
        {
            let mut st = app.store.lock().unwrap();
            if let Some(s) = st.books.get_mut(&nb).and_then(|b| b.sources.iter_mut().find(|s| s.id == sid)) {
                s.summary = summary.clone();
                s.topics = topics.clone();
            }
            st.save(&nb).ok();
        }
        job.emit(json!({"t":"guide","source": sid, "summary": summary, "topics": topics}));
        Ok(())
    }
    .await;
    match r {
        Ok(()) => job.finish(json!({"t":"done"})),
        Err(e) => job.finish(json!({"t":"error","msg": e.to_string()})),
    }
}

/// Notebook overview shown at the top of the chat: a summary and suggested questions.
pub async fn run_overview(app: Arc<App>, job: Arc<Job>, nb: String, basis: Vec<String>) {
    let r: Result<()> = async {
        let settings = app.settings.read().unwrap().clone();
        let (chunks, title) = notebook_chunks(&app, &nb, Some(&basis));
        let text = retrieve::plain_block(&retrieve::select(&chunks, None, 40_000));
        let prompt = format!(
            "These are the sources in a notebook titled \"{title}\". Write the notebook overview.\n\
FORMAT — exactly:\nEMOJI: <one emoji that fits the subject>\nTITLE: <a 2-6 word notebook title>\nSUMMARY: <one paragraph, 3-5 sentences, synthesising what the sources cover together; put the most important terms in **bold**>\n\
QUESTIONS:\n- <an insightful question a reader could ask>\n- <another>\n- <another>\n\nSOURCES:\n{text}"
        );
        let mut rx = llm::stream(app.http.clone(), &settings, vec![msg("system", SYSTEM), msg("user", prompt)], 0.5, 700);
        let mut out = String::new();
        while let Some(d) = rx.recv().await {
            let d = d?;
            out.push_str(&d);
            job.emit(json!({"t":"delta","text": d}));
        }
        let (emoji, new_title, summary, questions) = parse_overview(&out);
        {
            let mut st = app.store.lock().unwrap();
            if let Some(b) = st.books.get_mut(&nb) {
                b.overview = store::Overview { summary: summary.clone(), questions: questions.clone(), basis };
                // name an untitled notebook after its sources, like NotebookLM does
                if b.title == "Untitled notebook" {
                    if let Some(t) = new_title {
                        b.title = t;
                    }
                    if let Some(e) = emoji {
                        b.emoji = e;
                    }
                }
            }
            st.save(&nb).ok();
        }
        job.emit(json!({"t":"overview","summary": summary, "questions": questions}));
        let _ = &title;
        Ok(())
    }
    .await;
    match r {
        Ok(()) => job.finish(json!({"t":"done"})),
        Err(e) => job.finish(json!({"t":"error","msg": e.to_string()})),
    }
}

fn is_emoji(c: char) -> bool {
    matches!(c as u32, 0x1F300..=0x1FAFF | 0x2600..=0x27BF | 0x2B00..=0x2BFF | 0x1F000..=0x1F2FF)
}

/// Read the overview whether or not the model kept the EMOJI/TITLE/SUMMARY labels.
pub fn parse_overview(out: &str) -> (Option<String>, Option<String>, String, Vec<String>) {
    let label = |l: &str| l.trim().trim_matches(|c| c == '*' || c == '#' || c == ' ').to_string();
    let mut emoji = None;
    let mut title = None;
    let mut summary = Vec::new();
    let mut questions = Vec::new();
    let mut in_q = false;
    for line in out.lines() {
        let l = label(line);
        if l.is_empty() {
            continue;
        }
        let up = l.to_uppercase();
        if up.starts_with("QUESTIONS") {
            in_q = true;
            continue;
        }
        if up.starts_with("SOURCES") {
            break;
        }
        if in_q {
            let q = line.trim().trim_start_matches(['-', '*', '•', ' ']).trim_start_matches(|c: char| c.is_ascii_digit() || c == '.' || c == ')').trim();
            if !q.is_empty() && questions.len() < 3 {
                questions.push(q.trim_matches('*').to_string());
            }
            continue;
        }
        if let Some(e) = l.strip_prefix("EMOJI:") {
            emoji = e.trim().chars().next().filter(|c| is_emoji(*c)).map(|c| c.to_string());
        } else if let Some(t) = l.strip_prefix("TITLE:") {
            title = Some(t.trim().trim_matches(['"', '*']).to_string());
        } else if let Some(x) = l.strip_prefix("SUMMARY:") {
            summary.push(x.trim().to_string());
        } else if title.is_none() && summary.is_empty() && l.chars().count() < 90 {
            // unlabeled heading line, e.g. "🧬 **Tardigrades: Nature's Survivors**"
            let mut t = l.clone();
            if let Some(c) = t.chars().next().filter(|c| is_emoji(*c)) {
                emoji.get_or_insert(c.to_string());
                t = t.chars().skip(1).collect::<String>().trim_start_matches('\u{FE0F}').to_string();
            }
            title = Some(t.trim().trim_matches(['*', '"', ' ']).to_string());
        } else {
            summary.push(line.trim().to_string());
        }
    }
    let title = title.filter(|t| !t.is_empty() && t.chars().count() <= 80);
    (emoji, title, summary.join(" ").trim().to_string(), questions)
}

/// Chat prompt with numbered passages for citations.
pub fn chat_messages(history: &[store::Msg], ctx: &str, question: &str) -> Vec<Value> {
    let mut m = vec![msg(
        "system",
        format!(
            "{SYSTEM}\nAnswer the user's question using ONLY the numbered passages below. After each claim, cite the passage(s) it comes from \
with bracketed numbers like [3] or [2][5]. If the passages don't contain the answer, say so plainly. \
Use Markdown for structure (short paragraphs, bullets, bold key terms) when it helps.\n\nPASSAGES:\n{ctx}"
        ),
    )];
    for h in history.iter().rev().take(8).collect::<Vec<_>>().into_iter().rev() {
        // strip old citation markers: their numbers referred to different passages
        let c = regex::Regex::new(r"\[\d+\]").unwrap().replace_all(&h.content, "");
        m.push(msg(if h.role == "user" { "user" } else { "assistant" }, c.into_owned()));
    }
    // Restate the citation rule next to the question: small models forget it after long passages.
    m.push(msg(
        "user",
        format!(
            "{question}\n\n(Answer from the numbered passages only. Put the passage number in square brackets right after every sentence that uses it, e.g. \"Tardigrades can survive vacuum [4].\" Every paragraph and bullet needs at least one citation.)"
        ),
    ));
    m
}
