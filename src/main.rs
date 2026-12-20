//! Quire — a local, NotebookLM-style research notebook written in Rust.
//! Sources on the left, cited chat in the middle, Studio on the right; everything runs on this PC:
//! the llama.cpp router for text and Voxwave's voices (Chatterbox Turbo, Kokoro, Pocket) for speech.

mod ingest;
mod llm;
mod retrieve;
mod store;
mod studio;
mod tts;

use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, Multipart, Path, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response, Sse, sse::Event},
    routing::{delete, get, post},
};
use futures::Stream;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Arc, Mutex, RwLock};
use store::{Citation, Msg, Note, Output, Source, Store, new_id, now};
use studio::Job;

pub struct App {
    pub store: Mutex<Store>,
    pub jobs: Mutex<HashMap<String, Arc<Job>>>,
    pub http: reqwest::Client,
    pub settings: RwLock<llm::Settings>,
}

type S = State<Arc<App>>;

struct ApiErr(StatusCode, String);
impl IntoResponse for ApiErr {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error": self.1}))).into_response()
    }
}
impl From<anyhow::Error> for ApiErr {
    fn from(e: anyhow::Error) -> Self {
        ApiErr(StatusCode::BAD_REQUEST, e.to_string())
    }
}
type R<T> = Result<T, ApiErr>;
fn nf() -> ApiErr {
    ApiErr(StatusCode::NOT_FOUND, "not found".into())
}

// ---------- static UI ----------

fn asset(name: &str) -> String {
    // QUIRE_STATIC=path/to/static serves files from disk (edit-and-reload while developing)
    if let Ok(dir) = std::env::var("QUIRE_STATIC") {
        if let Ok(s) = std::fs::read_to_string(std::path::Path::new(&dir).join(name)) {
            return s;
        }
    }
    match name {
        "index.html" => include_str!("../static/index.html"),
        "app.css" => include_str!("../static/app.css"),
        "app.js" => include_str!("../static/app.js"),
        _ => "",
    }
    .to_string()
}

async fn index() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], asset("index.html"))
}
async fn css() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css"), (header::CACHE_CONTROL, "no-store")], asset("app.css"))
}
async fn js() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/javascript"), (header::CACHE_CONTROL, "no-store")], asset("app.js"))
}

// ---------- notebooks ----------

async fn list_notebooks(State(app): S) -> Json<Value> {
    let st = app.store.lock().unwrap();
    let mut v: Vec<_> = st.books.values().collect();
    v.sort_by_key(|b| std::cmp::Reverse(b.updated.max(b.created)));
    Json(json!(v.iter().map(|b| json!({
        "id": b.id, "title": b.title, "emoji": b.emoji, "created": b.created, "updated": b.updated,
        "sources": b.sources.len(),
    })).collect::<Vec<_>>()))
}

#[derive(Deserialize)]
struct NewBook {
    #[serde(default)]
    title: String,
}
async fn create_notebook(State(app): S, Json(b): Json<NewBook>) -> R<Json<Value>> {
    let id = app.store.lock().unwrap().create(&b.title)?;
    Ok(Json(json!({"id": id})))
}

async fn get_notebook(State(app): S, Path(id): Path<String>) -> R<Json<Value>> {
    let st = app.store.lock().unwrap();
    let b = st.books.get(&id).ok_or_else(nf)?;
    Ok(Json(serde_json::to_value(b).unwrap()))
}

async fn patch_notebook(State(app): S, Path(id): Path<String>, Json(p): Json<Value>) -> R<Json<Value>> {
    let mut st = app.store.lock().unwrap();
    let b = st.books.get_mut(&id).ok_or_else(nf)?;
    if let Some(t) = p["title"].as_str() {
        b.title = t.trim().to_string();
    }
    if let Some(e) = p["emoji"].as_str() {
        b.emoji = e.to_string();
    }
    st.save(&id)?;
    Ok(Json(json!({"ok": true})))
}

async fn delete_notebook(State(app): S, Path(id): Path<String>) -> R<Json<Value>> {
    app.store.lock().unwrap().delete(&id)?;
    Ok(Json(json!({"ok": true})))
}

// ---------- sources ----------

fn add_source(app: &Arc<App>, nb: &str, ex: ingest::Extracted, origin: &str) -> R<Source> {
    let mut st = app.store.lock().unwrap();
    if !st.books.contains_key(nb) {
        return Err(nf());
    }
    let src = Source {
        id: new_id(),
        title: ex.title,
        kind: ex.kind,
        origin: origin.into(),
        chars: ex.text.chars().count(),
        enabled: true,
        added: now(),
        ..Default::default()
    };
    let p = st.source_path(nb, &src.id);
    std::fs::create_dir_all(p.parent().unwrap()).map_err(anyhow::Error::from)?;
    std::fs::write(&p, &ex.text).map_err(anyhow::Error::from)?;
    st.books.get_mut(nb).unwrap().sources.push(src.clone());
    st.save(nb)?;
    drop(st);
    start_guide(app, nb, &src.id);
    Ok(src)
}

fn start_guide(app: &Arc<App>, nb: &str, sid: &str) -> String {
    let (jid, job) = studio::spawn_job(app);
    tokio::spawn(studio::run_guide(app.clone(), job, nb.to_string(), sid.to_string()));
    jid
}

async fn upload_sources(State(app): S, Path(nb): Path<String>, mut mp: Multipart) -> R<Json<Value>> {
    let mut added = Vec::new();
    let mut errors = Vec::new();
    while let Some(field) = mp.next_field().await.map_err(|e| ApiErr(StatusCode::BAD_REQUEST, e.to_string()))? {
        let name = field.file_name().unwrap_or("upload.txt").to_string();
        let bytes = field.bytes().await.map_err(|e| ApiErr(StatusCode::BAD_REQUEST, e.to_string()))?;
        match ingest::file(&name, &bytes).await {
            Ok(ex) => added.push(add_source(&app, &nb, ex, &name)?),
            Err(e) => errors.push(format!("{name}: {e}")),
        }
    }
    Ok(Json(json!({"added": added, "errors": errors})))
}

#[derive(Deserialize)]
struct UrlReq {
    url: String,
}
async fn url_source(State(app): S, Path(nb): Path<String>, Json(r): Json<UrlReq>) -> R<Json<Value>> {
    let mut added = Vec::new();
    let mut errors = Vec::new();
    // several links may be pasted at once, one per line or space-separated
    for u in r.url.split_whitespace() {
        match ingest::url(&app.http, u).await {
            Ok(ex) => added.push(add_source(&app, &nb, ex, u)?),
            Err(e) => errors.push(format!("{u}: {e}")),
        }
    }
    Ok(Json(json!({"added": added, "errors": errors})))
}

#[derive(Deserialize)]
struct TextReq {
    #[serde(default)]
    title: String,
    text: String,
}
async fn text_source(State(app): S, Path(nb): Path<String>, Json(r): Json<TextReq>) -> R<Json<Value>> {
    let ex = ingest::paste(&r.title, &r.text)?;
    let s = add_source(&app, &nb, ex, "pasted")?;
    Ok(Json(json!({"added": [s], "errors": []})))
}

async fn get_source(State(app): S, Path((nb, sid)): Path<(String, String)>) -> R<Json<Value>> {
    let st = app.store.lock().unwrap();
    let b = st.books.get(&nb).ok_or_else(nf)?;
    let s = b.sources.iter().find(|s| s.id == sid).ok_or_else(nf)?;
    Ok(Json(json!({"source": s, "text": st.source_text(&nb, &sid)})))
}

async fn patch_source(State(app): S, Path((nb, sid)): Path<(String, String)>, Json(p): Json<Value>) -> R<Json<Value>> {
    let mut st = app.store.lock().unwrap();
    let b = st.books.get_mut(&nb).ok_or_else(nf)?;
    if sid == "all" {
        if let Some(e) = p["enabled"].as_bool() {
            b.sources.iter_mut().for_each(|s| s.enabled = e);
        }
    } else {
        let s = b.sources.iter_mut().find(|s| s.id == sid).ok_or_else(nf)?;
        if let Some(e) = p["enabled"].as_bool() {
            s.enabled = e;
        }
        if let Some(t) = p["title"].as_str() {
            s.title = t.trim().to_string();
        }
    }
    st.save(&nb)?;
    Ok(Json(json!({"ok": true})))
}

async fn delete_source(State(app): S, Path((nb, sid)): Path<(String, String)>) -> R<Json<Value>> {
    let mut st = app.store.lock().unwrap();
    let p = st.source_path(&nb, &sid);
    let b = st.books.get_mut(&nb).ok_or_else(nf)?;
    b.sources.retain(|s| s.id != sid);
    std::fs::remove_file(p).ok();
    st.save(&nb)?;
    Ok(Json(json!({"ok": true})))
}

async fn regen_guide(State(app): S, Path((nb, sid)): Path<(String, String)>) -> R<Json<Value>> {
    Ok(Json(json!({"job": start_guide(&app, &nb, &sid)})))
}

async fn overview(State(app): S, Path(nb): Path<String>) -> R<Json<Value>> {
    let (basis, current) = {
        let st = app.store.lock().unwrap();
        let b = st.books.get(&nb).ok_or_else(nf)?;
        let ids: Vec<String> = b.sources.iter().map(|s| s.id.clone()).collect();
        (ids.clone(), b.overview.basis == ids && !b.overview.summary.is_empty())
    };
    if current || basis.is_empty() {
        return Ok(Json(json!({"job": null})));
    }
    let (jid, job) = studio::spawn_job(&app);
    tokio::spawn(studio::run_overview(app.clone(), job, nb, basis));
    Ok(Json(json!({"job": jid})))
}

// ---------- chat ----------

#[derive(Deserialize)]
struct ChatReq {
    message: String,
}

fn sse_json(v: Value) -> Result<Event, Infallible> {
    Ok(Event::default().data(v.to_string()))
}

async fn chat(State(app): S, Path(nb): Path<String>, Json(r): Json<ChatReq>) -> R<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    let history = {
        let st = app.store.lock().unwrap();
        st.books.get(&nb).ok_or_else(nf)?.chat.clone()
    };
    let (chunks, _) = studio::notebook_chunks(&app, &nb, None);
    // use recent conversation for retrieval too, so follow-ups ("tell me more") still find passages
    let q = format!("{} {}", history.iter().rev().take(2).map(|m| m.content.chars().take(300).collect::<String>()).collect::<Vec<_>>().join(" "), r.message);
    let picked = retrieve::select(&chunks, Some(&q), 36_000);
    let cites: Vec<Citation> = picked
        .iter()
        .enumerate()
        .map(|(i, c)| Citation { n: i + 1, source_id: c.source_id.clone(), source_title: c.source_title.clone(), start: c.start, end: c.end, text: c.text.clone() })
        .collect();
    let messages = studio::chat_messages(&history, &retrieve::context_block(&picked), &r.message);
    let settings = app.settings.read().unwrap().clone();
    let no_sources = chunks.is_empty();
    let mut rx = llm::stream(app.http.clone(), &settings, messages, 0.4, 2500);
    let question = r.message.clone();
    let app2 = app.clone();
    let stream = async_stream(move |tx| async move {
        let _ = tx.send(sse_json(json!({"t":"cites","cites": cites}))).await;
        if no_sources {
            let _ = tx.send(sse_json(json!({"t":"error","msg":"Add or select a source first — answers come only from your sources."}))).await;
            return;
        }
        let mut answer = String::new();
        let mut failed = None;
        while let Some(d) = rx.recv().await {
            match d {
                Ok(t) => {
                    answer.push_str(&t);
                    if tx.send(sse_json(json!({"t":"delta","text": t}))).await.is_err() {
                        break; // browser closed / stopped: keep what we have
                    }
                }
                Err(e) => {
                    failed = Some(e.to_string());
                    break;
                }
            }
        }
        if !answer.trim().is_empty() {
            // keep only the passages the answer actually cites
            let used: Vec<usize> = regex::Regex::new(r"\[(\d+(?:\s*[,–-]\s*\d+)*)\]")
                .unwrap()
                .captures_iter(&answer)
                .flat_map(|c| {
                    let nums: Vec<usize> = c[1].split(|ch: char| !ch.is_ascii_digit()).filter_map(|x| x.parse().ok()).collect();
                    // [3-6] means 3,4,5,6
                    if c[1].contains(['-', '–']) && nums.len() == 2 && nums[1] >= nums[0] && nums[1] - nums[0] < 12 {
                        (nums[0]..=nums[1]).collect()
                    } else {
                        nums
                    }
                })
                .collect();
            let kept: Vec<Citation> = cites.into_iter().filter(|c| used.contains(&c.n)).collect();
            let mut st = app2.store.lock().unwrap();
            if let Some(b) = st.books.get_mut(&nb) {
                b.chat.push(Msg { role: "user".into(), content: question, citations: vec![] });
                b.chat.push(Msg { role: "assistant".into(), content: answer, citations: kept });
            }
            st.save(&nb).ok();
        }
        let _ = tx.send(sse_json(match failed {
            Some(m) => json!({"t":"error","msg": m}),
            None => json!({"t":"done"}),
        }))
        .await;
    });
    Ok(Sse::new(stream).keep_alive(axum::response::sse::KeepAlive::default()))
}

/// Small helper: build a Stream from an async producer writing to a channel.
fn async_stream<F, Fut>(f: F) -> impl Stream<Item = Result<Event, Infallible>>
where
    F: FnOnce(tokio::sync::mpsc::Sender<Result<Event, Infallible>>) -> Fut,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let (tx, rx) = tokio::sync::mpsc::channel(256);
    tokio::spawn(f(tx));
    tokio_stream_from(rx)
}

fn tokio_stream_from<T: Send + 'static>(mut rx: tokio::sync::mpsc::Receiver<T>) -> impl Stream<Item = T> {
    futures::stream::poll_fn(move |cx| rx.poll_recv(cx))
}

async fn clear_chat(State(app): S, Path(nb): Path<String>) -> R<Json<Value>> {
    let mut st = app.store.lock().unwrap();
    st.books.get_mut(&nb).ok_or_else(nf)?.chat.clear();
    st.save(&nb)?;
    Ok(Json(json!({"ok": true})))
}

// ---------- notes ----------

#[derive(Deserialize)]
struct NoteReq {
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    from_chat: bool,
}
async fn add_note(State(app): S, Path(nb): Path<String>, Json(r): Json<NoteReq>) -> R<Json<Value>> {
    let mut st = app.store.lock().unwrap();
    let b = st.books.get_mut(&nb).ok_or_else(nf)?;
    let title = if r.title.trim().is_empty() {
        let t: String = tts::speakable(r.body.lines().find(|l| !l.trim().is_empty()).unwrap_or("New note")).chars().take(60).collect();
        if t.is_empty() { "New note".into() } else { t }
    } else {
        r.title
    };
    let n = Note { id: new_id(), title, body: r.body, from_chat: r.from_chat, created: now() };
    b.notes.insert(0, n.clone());
    st.save(&nb)?;
    Ok(Json(serde_json::to_value(n).unwrap()))
}
async fn patch_note(State(app): S, Path((nb, id)): Path<(String, String)>, Json(p): Json<Value>) -> R<Json<Value>> {
    let mut st = app.store.lock().unwrap();
    let n = st.books.get_mut(&nb).ok_or_else(nf)?.notes.iter_mut().find(|n| n.id == id).ok_or_else(nf)?;
    if let Some(t) = p["title"].as_str() {
        n.title = t.to_string();
    }
    if let Some(t) = p["body"].as_str() {
        n.body = t.to_string();
    }
    st.save(&nb)?;
    Ok(Json(json!({"ok": true})))
}
async fn delete_note(State(app): S, Path((nb, id)): Path<(String, String)>) -> R<Json<Value>> {
    let mut st = app.store.lock().unwrap();
    st.books.get_mut(&nb).ok_or_else(nf)?.notes.retain(|n| n.id != id);
    st.save(&nb)?;
    Ok(Json(json!({"ok": true})))
}
async fn note_to_source(State(app): S, Path((nb, id)): Path<(String, String)>) -> R<Json<Value>> {
    let note = {
        let st = app.store.lock().unwrap();
        st.books.get(&nb).ok_or_else(nf)?.notes.iter().find(|n| n.id == id).cloned().ok_or_else(nf)?
    };
    let mut ex = ingest::paste(&note.title, &note.body)?;
    ex.kind = "note".into();
    let s = add_source(&app, &nb, ex, "note")?;
    Ok(Json(json!({"added": [s]})))
}

// ---------- studio ----------

#[derive(Deserialize)]
struct StudioReq {
    kind: String,
    #[serde(default)]
    options: Value,
}
async fn start_studio(State(app): S, Path(nb): Path<String>, Json(r): Json<StudioReq>) -> R<Json<Value>> {
    let label = match r.kind.as_str() {
        "audio" => "Audio Overview",
        "video" => "Video Overview",
        "mindmap" => "Mind Map",
        "flashcards" => "Flashcards",
        "quiz" => "Quiz",
        "table" => "Data Table",
        "slides" => "Slide Deck",
        "infographic" => "Infographic",
        "report" => "Report",
        _ => return Err(ApiErr(StatusCode::BAD_REQUEST, "unknown output kind".into())),
    };
    let (jid, job) = studio::spawn_job(&app);
    let out = Output {
        id: new_id(),
        job: jid.clone(),
        kind: r.kind.clone(),
        title: format!("{label} (generating…)"),
        status: "generating".into(),
        options: if r.options.is_null() { json!({}) } else { r.options.clone() },
        created: now(),
        ..Default::default()
    };
    {
        let mut st = app.store.lock().unwrap();
        st.books.get_mut(&nb).ok_or_else(nf)?.outputs.insert(0, out.clone());
        st.save(&nb)?;
    }
    tokio::spawn(studio::run_studio(app.clone(), job, nb, out.id.clone(), r.kind, out.options.clone()));
    Ok(Json(json!({"job": jid, "output": out})))
}

async fn delete_output(State(app): S, Path((nb, oid)): Path<(String, String)>) -> R<Json<Value>> {
    let mut st = app.store.lock().unwrap();
    let m = st.media_dir(&nb, &oid);
    st.books.get_mut(&nb).ok_or_else(nf)?.outputs.retain(|o| o.id != oid);
    std::fs::remove_dir_all(m).ok();
    st.save(&nb)?;
    Ok(Json(json!({"ok": true})))
}

async fn rename_output(State(app): S, Path((nb, oid)): Path<(String, String)>, Json(p): Json<Value>) -> R<Json<Value>> {
    let mut st = app.store.lock().unwrap();
    let o = st.books.get_mut(&nb).ok_or_else(nf)?.outputs.iter_mut().find(|o| o.id == oid).ok_or_else(nf)?;
    if let Some(t) = p["title"].as_str() {
        o.title = t.to_string();
    }
    st.save(&nb)?;
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
struct JoinReq {
    question: String,
    #[serde(default)]
    at: usize,
}
async fn join(State(app): S, Path((nb, oid)): Path<(String, String)>, Json(r): Json<JoinReq>) -> R<Json<Value>> {
    let (jid, job) = studio::spawn_job(&app);
    tokio::spawn(studio::run_join(app.clone(), job, nb, oid, r.question, r.at));
    Ok(Json(json!({"job": jid})))
}

// ---------- jobs (live progress over SSE) ----------

async fn job_stream(State(app): S, Path(jid): Path<String>) -> R<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    let job = app.jobs.lock().unwrap().get(&jid).cloned().ok_or_else(nf)?;
    let stream = async_stream(move |tx| async move {
        let mut rx = job.ver.subscribe();
        let mut idx = 0usize;
        loop {
            let (batch, done) = {
                let ev = job.events.lock().unwrap();
                (ev[idx..].to_vec(), job.done.load(std::sync::atomic::Ordering::SeqCst))
            };
            idx += batch.len();
            for e in batch {
                if tx.send(sse_json(e)).await.is_err() {
                    return;
                }
            }
            if done && idx >= job.events.lock().unwrap().len() {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    });
    Ok(Sse::new(stream).keep_alive(axum::response::sse::KeepAlive::default()))
}

async fn cancel_job(State(app): S, Path(jid): Path<String>) -> R<Json<Value>> {
    if let Some(j) = app.jobs.lock().unwrap().get(&jid) {
        j.cancel.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    Ok(Json(json!({"ok": true})))
}

// ---------- media, voices, settings ----------

async fn media(State(app): S, Path((nb, oid, file)): Path<(String, String, String)>) -> R<Response> {
    if [&nb, &oid, &file].iter().any(|s| s.contains('/') || s.contains("..")) {
        return Err(nf());
    }
    let p = app.store.lock().unwrap().media_dir(&nb, &oid).join(&file);
    let bytes = tokio::fs::read(&p).await.map_err(|_| nf())?;
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, "audio/wav")
        .header(header::CACHE_CONTROL, "max-age=3600")
        .body(Body::from(bytes))
        .unwrap())
}

async fn voices() -> Json<Value> {
    Json(json!(tts::voices()))
}

#[derive(Deserialize)]
struct TtsReq {
    voice: String,
    text: String,
}
async fn speak(Json(r): Json<TtsReq>) -> R<Response> {
    let a = tts::synth(&r.voice, &r.text).await?;
    let bytes = tts::wav_bytes(&a)?;
    Ok(Response::builder().header(header::CONTENT_TYPE, "audio/wav").body(Body::from(bytes)).unwrap())
}

fn settings_path(app: &App) -> std::path::PathBuf {
    app.store.lock().unwrap().root.join("settings.json")
}
async fn get_settings(State(app): S) -> Json<Value> {
    let s = app.settings.read().unwrap().clone();
    let models = llm::models(&app.http, &s).await;
    Json(json!({"settings": s, "models": models}))
}
async fn put_settings(State(app): S, Json(s): Json<llm::Settings>) -> R<Json<Value>> {
    std::fs::write(settings_path(&app), serde_json::to_vec_pretty(&s).unwrap()).map_err(anyhow::Error::from)?;
    *app.settings.write().unwrap() = s;
    Ok(Json(json!({"ok": true})))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let store = Store::open()?;
    let settings: llm::Settings = std::fs::read(store.root.join("settings.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let app = Arc::new(App {
        store: Mutex::new(store),
        jobs: Mutex::new(HashMap::new()),
        http: reqwest::Client::builder().connect_timeout(std::time::Duration::from_secs(10)).build()?,
        settings: RwLock::new(settings),
    });
    let r = Router::new()
        .route("/", get(index))
        .route("/nb/{id}", get(index))
        .route("/app.css", get(css))
        .route("/app.js", get(js))
        .route("/api/notebooks", get(list_notebooks).post(create_notebook))
        .route("/api/nb/{id}", get(get_notebook).patch(patch_notebook).delete(delete_notebook))
        .route("/api/nb/{id}/sources/upload", post(upload_sources))
        .route("/api/nb/{id}/sources/url", post(url_source))
        .route("/api/nb/{id}/sources/text", post(text_source))
        .route("/api/nb/{id}/sources/{sid}", get(get_source).patch(patch_source).delete(delete_source))
        .route("/api/nb/{id}/sources/{sid}/guide", post(regen_guide))
        .route("/api/nb/{id}/overview", post(overview))
        .route("/api/nb/{id}/chat", post(chat).delete(clear_chat))
        .route("/api/nb/{id}/notes", post(add_note))
        .route("/api/nb/{id}/notes/{nid}", delete(delete_note).patch(patch_note))
        .route("/api/nb/{id}/notes/{nid}/to-source", post(note_to_source))
        .route("/api/nb/{id}/studio", post(start_studio))
        .route("/api/nb/{id}/outputs/{oid}", delete(delete_output).patch(rename_output))
        .route("/api/nb/{id}/outputs/{oid}/join", post(join))
        .route("/api/jobs/{jid}", get(job_stream))
        .route("/api/jobs/{jid}/cancel", post(cancel_job))
        .route("/media/{nb}/{oid}/{file}", get(media))
        .route("/api/voices", get(voices))
        .route("/api/tts", post(speak))
        .route("/api/settings", get(get_settings).put(put_settings))
        .layer(DefaultBodyLimit::max(200 * 1024 * 1024))
        .with_state(app);
    let addr = std::env::var("QUIRE_ADDR").unwrap_or_else(|_| "127.0.0.1:7788".into());
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    println!("Quire is running at http://{addr}");
    axum::serve(listener, r).await?;
    Ok(())
}
