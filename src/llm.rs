//! Streaming chat client for an OpenAI-compatible server (the llama.cpp router on :8082 by default).

use anyhow::{Result, anyhow, bail};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::mpsc;

#[derive(Serialize, Deserialize, Clone)]
pub struct Settings {
    pub llm_url: String,
    pub model: String,
    /// Default voices, as "engine:voice" (chatterbox:emma_lively, kokoro:af_heart, pocket:alba)
    pub host_a: String,
    pub host_b: String,
    pub narrator: String,
    /// Read chat answers aloud automatically.
    #[serde(default)]
    pub speak_answers: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            llm_url: std::env::var("QUIRE_LLM_URL").unwrap_or_else(|_| "http://127.0.0.1:8082/v1".into()),
            model: "qwen3.5-9b-abliterated".into(),
            host_a: "chatterbox:emma_lively".into(),
            host_b: "chatterbox:marcus_warm".into(),
            narrator: "chatterbox:sarah_clear".into(),
            speak_answers: false,
        }
    }
}

pub fn msg(role: &str, content: impl Into<String>) -> serde_json::Value {
    json!({"role": role, "content": content.into()})
}

/// Start a streamed completion. Text deltas arrive on the returned channel; the stream
/// ends with Ok(None)-like closure, or an Err message.
pub fn stream(
    http: reqwest::Client,
    s: &Settings,
    messages: Vec<serde_json::Value>,
    temperature: f32,
    max_tokens: u32,
) -> mpsc::Receiver<Result<String>> {
    let (tx, rx) = mpsc::channel(256);
    let url = format!("{}/chat/completions", s.llm_url.trim_end_matches('/'));
    let body = json!({
        "model": s.model,
        "messages": messages,
        "stream": true,
        "temperature": temperature,
        "max_tokens": max_tokens,
        // Qwen: answer directly instead of thinking first (much faster on a local GPU).
        "chat_template_kwargs": {"enable_thinking": false},
        "reasoning_effort": "low",
    });
    tokio::spawn(async move {
        if let Err(e) = run(http, url, body, &tx).await {
            let _ = tx.send(Err(e)).await;
        }
    });
    rx
}

async fn run(http: reqwest::Client, url: String, body: serde_json::Value, tx: &mpsc::Sender<Result<String>>) -> Result<()> {
    let resp = http
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| anyhow!("Can't reach the model server at {url}: {e}"))?;
    if !resp.status().is_success() {
        let code = resp.status();
        let t = resp.text().await.unwrap_or_default();
        bail!("Model server answered {code}: {}", t.chars().take(400).collect::<String>());
    }
    let mut bytes = resp.bytes_stream();
    let mut buf = String::new();
    let mut in_think = false;
    while let Some(chunk) = bytes.next().await {
        let chunk = chunk?;
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(nl) = buf.find('\n') {
            let line: String = buf.drain(..=nl).collect();
            let line = line.trim();
            let Some(data) = line.strip_prefix("data:") else { continue };
            let data = data.trim();
            if data == "[DONE]" {
                return Ok(());
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(data) else { continue };
            if let Some(err) = v.get("error") {
                bail!("Model error: {err}");
            }
            if let Some(mut t) = v["choices"][0]["delta"]["content"].as_str().map(str::to_string) {
                // Some templates still emit <think>…</think> inline: drop it.
                if t.contains("<think>") {
                    in_think = true;
                    t = t.split("<think>").next().unwrap_or("").to_string();
                }
                if in_think {
                    if let Some(after) = t.split("</think>").nth(1) {
                        in_think = false;
                        t = after.to_string();
                    } else {
                        continue;
                    }
                }
                if !t.is_empty() && tx.send(Ok(t)).await.is_err() {
                    return Ok(()); // receiver gone (user cancelled)
                }
            }
        }
    }
    Ok(())
}

/// Convenience: collect a whole completion.
pub async fn complete(http: reqwest::Client, s: &Settings, messages: Vec<serde_json::Value>, temperature: f32, max_tokens: u32) -> Result<String> {
    let mut rx = stream(http, s, messages, temperature, max_tokens);
    let mut out = String::new();
    while let Some(d) = rx.recv().await {
        out.push_str(&d?);
    }
    Ok(out)
}

pub async fn models(http: &reqwest::Client, s: &Settings) -> Vec<String> {
    let url = format!("{}/models", s.llm_url.trim_end_matches('/'));
    let Ok(r) = http.get(url).send().await else { return vec![] };
    let Ok(v) = r.json::<serde_json::Value>().await else { return vec![] };
    v["data"]
        .as_array()
        .map(|a| a.iter().filter_map(|m| m["id"].as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}
