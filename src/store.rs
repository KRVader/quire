//! Notebooks on disk: ~/.local/share/quire/<notebook-id>/{notebook.json, sources/*.txt, media/*}

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Source {
    pub id: String,
    pub title: String,
    /// pdf, text, markdown, url, youtube, docx, epub, paste, note
    pub kind: String,
    #[serde(default)]
    pub origin: String,
    pub chars: usize,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub topics: Vec<String>,
    pub added: u64,
}

fn yes() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Note {
    pub id: String,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub from_chat: bool,
    pub created: u64,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Citation {
    pub n: usize,
    pub source_id: String,
    pub source_title: String,
    pub start: usize,
    pub end: usize,
    pub text: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Msg {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub citations: Vec<Citation>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Output {
    pub id: String,
    /// audio, video, mindmap, report, flashcards, quiz, table, slides, infographic
    pub kind: String,
    pub title: String,
    /// generating, ready, error
    pub status: String,
    #[serde(default)]
    pub options: serde_json::Value,
    /// The generated text (line-based format, parsed by the UI per kind).
    #[serde(default)]
    pub text: String,
    /// Audio segments, in order: file names under media/<output-id>/
    #[serde(default)]
    pub segments: Vec<Segment>,
    #[serde(default)]
    pub error: String,
    /// Live job id while generating (lets a reloaded page re-attach to the stream).
    #[serde(default)]
    pub job: String,
    pub created: u64,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Segment {
    pub index: usize,
    pub speaker: String,
    pub text: String,
    pub file: String,
    pub seconds: f32,
    /// For video overviews: which slide this narration belongs to.
    #[serde(default)]
    pub slide: usize,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Overview {
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub questions: Vec<String>,
    /// Source ids the overview was made from; regenerated when this changes.
    #[serde(default)]
    pub basis: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Notebook {
    pub id: String,
    pub title: String,
    pub emoji: String,
    pub created: u64,
    #[serde(default)]
    pub updated: u64,
    #[serde(default)]
    pub sources: Vec<Source>,
    #[serde(default)]
    pub notes: Vec<Note>,
    #[serde(default)]
    pub outputs: Vec<Output>,
    #[serde(default)]
    pub chat: Vec<Msg>,
    #[serde(default)]
    pub overview: Overview,
}

pub struct Store {
    pub root: PathBuf,
    pub books: HashMap<String, Notebook>,
}

impl Store {
    pub fn open() -> Result<Self> {
        let root = std::env::var_os("QUIRE_HOME").map(PathBuf::from).unwrap_or_else(|| {
            PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".local/share/quire")
        });
        std::fs::create_dir_all(&root)?;
        let mut books = HashMap::new();
        for e in std::fs::read_dir(&root)?.flatten() {
            let f = e.path().join("notebook.json");
            if let Ok(s) = std::fs::read_to_string(&f) {
                match serde_json::from_str::<Notebook>(&s) {
                    Ok(mut nb) => {
                        // A restart interrupts generation: mark leftovers as failed.
                        for o in nb.outputs.iter_mut().filter(|o| o.status == "generating") {
                            o.status = "error".into();
                            o.error = "Interrupted (Quire was restarted)".into();
                        }
                        books.insert(nb.id.clone(), nb);
                    }
                    Err(err) => eprintln!("quire: skipping {}: {err}", f.display()),
                }
            }
        }
        Ok(Self { root, books })
    }

    pub fn dir(&self, nb: &str) -> PathBuf {
        self.root.join(nb)
    }

    pub fn media_dir(&self, nb: &str, output: &str) -> PathBuf {
        self.dir(nb).join("media").join(output)
    }

    pub fn source_path(&self, nb: &str, src: &str) -> PathBuf {
        self.dir(nb).join("sources").join(format!("{src}.txt"))
    }

    pub fn source_text(&self, nb: &str, src: &str) -> String {
        std::fs::read_to_string(self.source_path(nb, src)).unwrap_or_default()
    }

    pub fn save(&mut self, nb: &str) -> Result<()> {
        let book = self.books.get_mut(nb).context("no such notebook")?;
        book.updated = now();
        let dir = self.root.join(nb);
        std::fs::create_dir_all(&dir)?;
        let tmp = dir.join("notebook.json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(book)?)?;
        std::fs::rename(tmp, dir.join("notebook.json"))?;
        Ok(())
    }

    pub fn create(&mut self, title: &str) -> Result<String> {
        let id = new_id();
        let emojis = ["📘", "📗", "📙", "📕", "🧪", "🧭", "🛰️", "🎙️", "🧠", "🗂️", "🌿", "⚙️"];
        let emoji = emojis[(now() as usize) % emojis.len()].to_string();
        let nb = Notebook {
            id: id.clone(),
            title: if title.trim().is_empty() { "Untitled notebook".into() } else { title.trim().into() },
            emoji,
            created: now(),
            updated: now(),
            ..Default::default()
        };
        std::fs::create_dir_all(self.root.join(&id).join("sources"))?;
        self.books.insert(id.clone(), nb);
        self.save(&id)?;
        Ok(id)
    }

    pub fn delete(&mut self, nb: &str) -> Result<()> {
        if self.books.remove(nb).is_some() {
            std::fs::remove_dir_all(self.root.join(nb)).ok();
        }
        Ok(())
    }
}
