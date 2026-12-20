//! Chunking and BM25 retrieval. Chunks keep byte offsets into the source text so a
//! citation can open the source with the exact passage highlighted.

use std::collections::HashMap;

#[derive(Clone)]
pub struct Chunk {
    pub source_id: String,
    pub source_title: String,
    pub start: usize,
    pub end: usize,
    pub text: String,
    /// Position of this chunk within its source (0-based).
    pub ord: usize,
}

const TARGET: usize = 900;

/// Split on paragraph boundaries into ~900-char pieces; very long paragraphs are cut on sentences.
pub fn chunk(source_id: &str, title: &str, text: &str) -> Vec<Chunk> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut cur_start = 0usize;
    let mut cur_end = 0usize;
    let bytes = text.as_bytes();
    let push = |out: &mut Vec<Chunk>, s: usize, e: usize| {
        let piece = text[s..e].trim();
        if piece.chars().any(|c| c.is_alphanumeric()) {
            // tighten offsets to the trimmed text
            let lead = text[s..e].len() - text[s..e].trim_start().len();
            let s2 = s + lead;
            out.push(Chunk {
                source_id: source_id.into(),
                source_title: title.into(),
                start: s2,
                end: s2 + piece.len(),
                text: piece.to_string(),
                ord: out.len(),
            });
        }
    };
    // Walk paragraph boundaries ("\n\n") and single newlines when chunks get long.
    let mut i = 0;
    while i <= bytes.len() {
        let at_end = i == bytes.len();
        let para_break = !at_end && bytes[i] == b'\n' && (i + 1 < bytes.len() && bytes[i + 1] == b'\n');
        let line_break = !at_end && bytes[i] == b'\n';
        let sentence_break = !at_end && matches!(bytes[i], b'.' | b'!' | b'?') && i + 1 < bytes.len() && bytes[i + 1] == b' ';
        let len = i - cur_start;
        let cut = at_end
            || (para_break && len >= TARGET / 2)
            || (line_break && len >= TARGET)
            || (sentence_break && len >= TARGET * 2)
            || len >= TARGET * 3;
        if cut && text.is_char_boundary(i) {
            let e = if sentence_break { i + 1 } else { i };
            cur_end = e;
            push(&mut out, cur_start, cur_end);
            cur_start = cur_end;
            start = cur_end;
        }
        if at_end {
            break;
        }
        i += 1;
    }
    let _ = (start, cur_end);
    out
}

fn tokens(s: &str) -> Vec<String> {
    const STOP: &[&str] = &[
        "the", "a", "an", "and", "or", "of", "to", "in", "is", "are", "was", "were", "for", "on", "with", "as",
        "by", "at", "it", "this", "that", "be", "from", "what", "which", "who", "how", "why", "does", "do", "did",
        "about", "can", "i", "you", "me", "my", "we", "our", "they", "their", "its", "not", "but", "if", "so",
        "tell", "explain", "please", "give",
    ];
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() > 1)
        .map(|w| w.to_lowercase())
        .filter(|w| !STOP.contains(&w.as_str()))
        .collect()
}

/// Rank chunks against a query with BM25. Returns indices, best first.
pub fn rank(chunks: &[Chunk], query: &str) -> Vec<(usize, f32)> {
    let q = tokens(query);
    if q.is_empty() || chunks.is_empty() {
        return Vec::new();
    }
    let docs: Vec<Vec<String>> = chunks.iter().map(|c| tokens(&c.text)).collect();
    let n = docs.len() as f32;
    let avg = docs.iter().map(|d| d.len()).sum::<usize>() as f32 / n.max(1.0);
    let mut df: HashMap<&str, f32> = HashMap::new();
    for d in &docs {
        let mut seen = std::collections::HashSet::new();
        for t in d {
            if seen.insert(t.as_str()) {
                *df.entry(t.as_str()).or_default() += 1.0;
            }
        }
    }
    let (k1, b) = (1.4f32, 0.75f32);
    let mut scores: Vec<(usize, f32)> = docs
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let mut tf: HashMap<&str, f32> = HashMap::new();
            for t in d {
                *tf.entry(t.as_str()).or_default() += 1.0;
            }
            let dl = d.len() as f32;
            let s: f32 = q
                .iter()
                .map(|t| {
                    let f = *tf.get(t.as_str()).unwrap_or(&0.0);
                    if f == 0.0 {
                        return 0.0;
                    }
                    let dfi = *df.get(t.as_str()).unwrap_or(&0.0);
                    let idf = ((n - dfi + 0.5) / (dfi + 0.5) + 1.0).ln();
                    idf * f * (k1 + 1.0) / (f + k1 * (1.0 - b + b * dl / avg.max(1.0)))
                })
                .sum();
            (i, s)
        })
        .collect();
    scores.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    scores
}

/// Pick chunks for a prompt within `budget` characters.
/// With a query: everything if it fits, else the best BM25 matches plus each source's opening.
/// Without a query (whole-notebook tasks): an even spread across every source.
pub fn select(chunks: &[Chunk], query: Option<&str>, budget: usize) -> Vec<Chunk> {
    let total: usize = chunks.iter().map(|c| c.text.len()).sum();
    if total <= budget {
        return chunks.to_vec();
    }
    let mut picked: Vec<usize> = Vec::new();
    let mut used = 0usize;
    let take = |i: usize, picked: &mut Vec<usize>, used: &mut usize| -> bool {
        if picked.contains(&i) {
            return true;
        }
        if *used + chunks[i].text.len() > budget {
            return false;
        }
        *used += chunks[i].text.len();
        picked.push(i);
        true
    };
    match query {
        Some(q) => {
            // every source's first chunk gives the model a sense of what each source is
            for (i, c) in chunks.iter().enumerate() {
                if c.ord == 0 && used < budget / 5 {
                    take(i, &mut picked, &mut used);
                }
            }
            for (i, score) in rank(chunks, q) {
                if score <= 0.0 && picked.len() >= 8 {
                    break;
                }
                if !take(i, &mut picked, &mut used) && used > budget * 9 / 10 {
                    break;
                }
            }
        }
        None => {
            // round-robin over sources, walking each one evenly from start to end
            let mut by_src: Vec<Vec<usize>> = Vec::new();
            let mut order: Vec<String> = Vec::new();
            for (i, c) in chunks.iter().enumerate() {
                match order.iter().position(|s| s == &c.source_id) {
                    Some(p) => by_src[p].push(i),
                    None => {
                        order.push(c.source_id.clone());
                        by_src.push(vec![i]);
                    }
                }
            }
            let share = budget / by_src.len().max(1);
            for list in &by_src {
                let len: usize = list.iter().map(|&i| chunks[i].text.len()).sum();
                let step = (len as f32 / share.max(1) as f32).ceil().max(1.0) as usize;
                for &i in list.iter().step_by(step) {
                    take(i, &mut picked, &mut used);
                }
            }
        }
    }
    picked.sort_by_key(|&i| (chunks[i].source_id.clone(), chunks[i].ord));
    // keep source order as in the notebook
    let pos = |id: &str| chunks.iter().position(|c| c.source_id == id).unwrap_or(0);
    picked.sort_by_key(|&i| (pos(&chunks[i].source_id), chunks[i].ord));
    picked.into_iter().map(|i| chunks[i].clone()).collect()
}

/// Render chunks as a numbered context block: [1] (Source title) text...
pub fn context_block(chunks: &[Chunk]) -> String {
    let mut s = String::new();
    for (i, c) in chunks.iter().enumerate() {
        s.push_str(&format!("[{}] (from \"{}\")\n{}\n\n", i + 1, c.source_title, c.text));
    }
    s
}

/// Plain source text grouped by source, for whole-notebook generation (no numbering).
pub fn plain_block(chunks: &[Chunk]) -> String {
    let mut s = String::new();
    let mut last = String::new();
    for c in chunks {
        if c.source_id != last {
            s.push_str(&format!("\n=== SOURCE: {} ===\n", c.source_title));
            last = c.source_id.clone();
        }
        s.push_str(&c.text);
        s.push_str("\n\n");
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chunks_cover_text_with_offsets() {
        let text = "Alpha paragraph about rust.\n\nBeta paragraph about python.\n\n".repeat(60);
        let cs = chunk("s", "T", &text);
        assert!(cs.len() > 2);
        for c in &cs {
            assert_eq!(&text[c.start..c.end], c.text);
        }
        let r = rank(&cs, "python");
        assert!(r[0].1 > 0.0);
    }
}
