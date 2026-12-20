# Quire

A local, NotebookLM-style research notebook written in Rust. Everything runs on this PC:
text from the llama.cpp router (`:8082`), speech from Voxwave's voices (Chatterbox Turbo, Kokoro, Pocket).

**Layout** (like NotebookLM): **Sources** on the left · **Chat** in the middle · **Studio** on the right.

## Features
- **Sources**: PDF, Word, EPUB, ODT, RTF, HTML, PPTX, Markdown/text, websites, YouTube (captions via yt-dlp), pasted text, notes → source.
  Each source gets a *source guide* (summary + key topics). Checkboxes choose which sources are used.
- **Chat** grounded in the selected sources, with numbered citation chips: hover to see the passage, click to open the source with it highlighted.
  Notebook overview + suggested questions; save answers to notes; read answers aloud.
- **Studio** — every output streams into a **live preview** while it's generated:
  - **Audio Overview** — Deep Dive / Brief / Critique / Debate; Shorter/Default/Longer; pick the two host voices; focus prompt.
    Lines are voiced as soon as the model writes them, so playback starts early. **Join** the show: ask the hosts a question mid-episode.
  - **Video Overview** — narrated slideshow with captions.
  - **Mind Map** (click a node to ask the chat), **Reports** (Briefing Doc, Study Guide, FAQ, Blog Post, Timeline, custom),
    **Flashcards**, **Quiz**, **Infographic**, **Slide Deck**, **Data Table** (CSV export).
- **Notes** in the Studio panel.

## Run
```sh
cargo build --release
./target/release/quire            # http://127.0.0.1:7788
./quire-app                       # starts the server if needed and opens an app window
```
Environment: `QUIRE_HOME` (data, default `~/.local/share/quire`), `QUIRE_ADDR`, `QUIRE_LLM_URL`,
`QUIRE_VOICE_HOME` (default `~/.local/share/codex-voice`), `QUIRE_STATIC=static` (serve the UI from disk while editing it).

## Layout of the code
- `src/main.rs` — HTTP API (axum), chat with citations, uploads, media.
- `src/studio.rs` — background jobs, prompts, the line-by-line speech pipeline, call-ins.
- `src/retrieve.rs` — chunking with byte offsets + BM25.
- `src/tts.rs` — Chatterbox socket client, Kokoro/Pocket renderers, WAV handling.
- `src/ingest.rs` — files, web pages, YouTube.
- `static/` — the UI (plain HTML/CSS/JS, embedded into the binary at build time).
