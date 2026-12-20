"use strict";
/* Quire — client. Plain JS, no build step, no network beyond this machine. */

// ---------------------------------------------------------------- utils
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(path, opts = {}) {
  const o = { ...opts, headers: { ...(opts.headers || {}) } };
  if (o.body && !(o.body instanceof FormData) && typeof o.body !== "string") {
    o.body = JSON.stringify(o.body);
    o.headers["Content-Type"] = "application/json";
  }
  const r = await fetch(path, o);
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("json") ? await r.json() : await r.blob();
  if (!r.ok) throw new Error(data?.error || r.statusText);
  return data;
}

function toast(msg, err = false) {
  const t = document.createElement("div");
  t.className = "toast" + (err ? " err" : "");
  t.textContent = msg;
  $("#toasts").append(t);
  setTimeout(() => t.remove(), err ? 6000 : 3200);
}

function ago(secs) {
  const d = Date.now() / 1000 - secs;
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)} min ago`;
  if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
  return new Date(secs * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
const fmtTime = s => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

/** Throttle a render to one per animation frame. */
function rafThrottle(fn) {
  let queued = false;
  return () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; fn(); }); } };
}

/** Read an SSE response from fetch (POST). */
async function readSSE(resp, onEvent) {
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const data = block.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
      if (data) try { onEvent(JSON.parse(data)); } catch (e) { console.warn(e); }
    }
  }
}

/** Follow a server job (GET SSE). Resolves when it ends. */
function followJob(jobId, onEvent) {
  return new Promise(resolve => {
    const es = new EventSource(`/api/jobs/${jobId}`);
    let finished = false;
    es.onmessage = e => {
      let ev; try { ev = JSON.parse(e.data); } catch { return; }
      onEvent(ev);
      if (ev.t === "done" || ev.t === "error") { finished = true; es.close(); resolve(ev); }
    };
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED || !finished) {
        es.close();
        if (!finished) resolve({ t: "lost" });
      }
    };
  });
}

// ---------------------------------------------------------------- markdown (streaming-safe)
function inline(s, ctx) {
  const codes = [];
  s = esc(s).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
       .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
       .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  if (ctx) {
    s = s.replace(/\[(\d+(?:\s*[,–-]\s*\d+)*)\]/g, (m, list) => {
      const ns = [];
      for (const part of list.split(",")) {
        const r = part.split(/[–-]/).map(x => parseInt(x));
        if (r.length === 2 && r[1] >= r[0] && r[1] - r[0] < 12) for (let k = r[0]; k <= r[1]; k++) ns.push(k);
        else ns.push(r[0]);
      }
      return ns.map(n => ctx.chip(n)).join("");
    });
  }
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}

function md(src, ctx) {
  const lines = String(src || "").replace(/\r/g, "").split("\n");
  let out = "", i = 0;
  const isBlock = l => /^(#{1,6}\s|```|\s*([-*+]|\d+[.)])\s|\s*\||\s*>|\s*(---|\*\*\*)\s*$)/.test(l);
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const buf = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++; out += `<pre><code>${esc(buf.join("\n"))}</code></pre>`; continue;
    }
    if (!l.trim()) { i++; continue; }
    let m;
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) { const n = Math.min(4, m[1].length); out += `<h${n}>${inline(m[2], ctx)}</h${n}>`; i++; continue; }
    if (/^\s*(---|\*\*\*|___)\s*$/.test(l)) { out += "<hr>"; i++; continue; }
    if (/^\s*\|/.test(l)) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++]);
      const cells = r => r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim());
      const body = rows.filter(r => !/^\s*\|?\s*:?-{2,}/.test(r));
      if (body.length) {
        out += "<table><thead><tr>" + cells(body[0]).map(c => `<th>${inline(c, ctx)}</th>`).join("") + "</tr></thead><tbody>";
        for (const r of body.slice(1)) out += "<tr>" + cells(r).map(c => `<td>${inline(c, ctx)}</td>`).join("") + "</tr>";
        out += "</tbody></table>";
      }
      continue;
    }
    if (/^\s*>/.test(l)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ""));
      out += `<blockquote>${md(buf.join("\n"), ctx)}</blockquote>`; continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
      const items = [];
      while (i < lines.length) {
        const x = lines[i];
        const mm = x.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (mm) { items.push({ ind: mm[1].replace(/\t/g, "  ").length, ord: /\d/.test(mm[2]), text: mm[3] }); i++; }
        else if (x.trim() && /^\s{2,}/.test(x) && items.length) { items.at(-1).text += " " + x.trim(); i++; }
        else break;
      }
      const stack = [];
      for (const it of items) {
        while (stack.length && it.ind < stack.at(-1).ind) out += `</li></${stack.pop().tag}>`;
        if (!stack.length || it.ind > stack.at(-1).ind) { const tag = it.ord ? "ol" : "ul"; out += `<${tag}>`; stack.push({ ind: it.ind, tag }); }
        else out += "</li>";
        out += `<li>${inline(it.text, ctx)}`;
      }
      while (stack.length) out += `</li></${stack.pop().tag}>`;
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !(buf.length && isBlock(lines[i]))) buf.push(lines[i++]);
    out += `<p>${inline(buf.join("\n"), ctx).replace(/\n/g, "<br>")}</p>`;
  }
  return out;
}

/** Citation context for one message: numbers chips in order of first use, like NotebookLM. */
function citeCtx(key, cites) {
  const byN = new Map((cites || []).map(c => [c.n, c]));
  const order = new Map();
  CITES[key] = byN;
  return {
    chip(n) {
      if (!byN.has(n)) return "";
      if (!order.has(n)) order.set(n, order.size + 1);
      return `<span class="cite" data-k="${key}" data-n="${n}">${order.get(n)}</span>`;
    },
  };
}
const CITES = {};

// ---------------------------------------------------------------- state
const S = {
  nb: null,           // current notebook
  left: null,         // null = list, else {sourceId, start, end}
  studio: null,       // null = home, {output}, {note}
  voices: [],
  settings: null,
  models: [],
  chatBusy: null,     // AbortController
  speaking: null,
};
const LIVE = {};      // output id -> {text, segments, status, title, error, full, attached}

function theme(t) {
  if (t) localStorage.setItem("quire-theme", t);
  const v = localStorage.getItem("quire-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.documentElement.classList.toggle("dark", v === "dark");
  return v;
}
theme();

// ---------------------------------------------------------------- routing
function go(path, push = true) {
  if (push && location.pathname !== path) history.pushState({}, "", path);
  route();
}
window.onpopstate = () => route();
document.addEventListener("click", e => {
  const a = e.target.closest("[data-nav]");
  if (a) { e.preventDefault(); go(a.dataset.nav); }
});

async function route() {
  stopSpeaking();
  const m = location.pathname.match(/^\/nb\/([^/]+)/);
  if (m) await openNotebook(m[1]);
  else await showHome();
}

// ---------------------------------------------------------------- home
async function showHome() {
  S.nb = null;
  document.title = "Quire";
  $("#workspace").hidden = true;
  $("#nbTitleWrap").hidden = true;
  const home = $("#home");
  home.hidden = false;
  const list = await api("/api/notebooks").catch(() => []);
  home.innerHTML = `
    <h1>Welcome to Quire</h1>
    <p class="lede">Your sources, a grounded chat, and a Studio of overviews — spoken by your own voices, all on this PC.</p>
    <div class="home-bar"><h3>${list.length ? "My notebooks" : "Get started"}</h3><span style="flex:1"></span>
      <button class="pill primary" id="newNb">＋ Create new</button></div>
    <div class="grid">
      <div class="nb-card new" id="newNb2"><div class="plus">＋</div><div>Create new notebook</div></div>
      ${list.map(b => `
        <div class="nb-card" data-nav="/nb/${b.id}">
          <button class="icon-btn menu" data-del="${b.id}" title="Delete notebook">🗑</button>
          <div class="emoji">${esc(b.emoji)}</div>
          <div class="t">${esc(b.title)}</div>
          <div class="m">${ago(b.updated || b.created)} · ${b.sources} source${b.sources === 1 ? "" : "s"}</div>
        </div>`).join("")}
    </div>`;
  const create = async () => { const r = await api("/api/notebooks", { method: "POST", body: { title: "" } }); go(`/nb/${r.id}`); setTimeout(() => openAddSources(), 50); };
  $("#newNb").onclick = create; $("#newNb2").onclick = create;
  $$("[data-del]", home).forEach(b => b.onclick = async e => {
    e.stopPropagation();
    const card = b.closest(".nb-card");
    if (!confirm(`Delete “${$(".t", card).textContent}” and all its sources and outputs?`)) return;
    await api(`/api/nb/${b.dataset.del}`, { method: "DELETE" });
    showHome();
  });
}

// ---------------------------------------------------------------- notebook
async function reloadNb() {
  if (!S.nb) return;
  S.nb = await api(`/api/nb/${S.nb.id}`);
}

async function openNotebook(id) {
  try { S.nb = await api(`/api/nb/${id}`); }
  catch { toast("That notebook doesn't exist", true); return go("/"); }
  S.left = null; S.studio = null;
  $("#home").hidden = true;
  $("#workspace").hidden = false;
  $("#nbTitleWrap").hidden = false;
  renderTitle();
  renderSources();
  renderChat();
  renderStudio();
  for (const o of S.nb.outputs) if (o.status === "generating" && o.job) attachOutput(o);
  ensureOverview();
  pollGuides();
}

function renderTitle() {
  document.title = `${S.nb.title} · Quire`;
  $("#nbEmoji").textContent = S.nb.emoji;
  const t = $("#nbTitle");
  if (document.activeElement !== t) t.value = S.nb.title;
}
$("#nbTitle").addEventListener("change", async e => {
  const title = e.target.value.trim() || "Untitled notebook";
  await api(`/api/nb/${S.nb.id}`, { method: "PATCH", body: { title } });
  S.nb.title = title; renderTitle(); renderChat();
});
$("#nbTitle").addEventListener("keydown", e => { if (e.key === "Enter") e.target.blur(); });
$("#nbEmoji").onclick = () => {
  const set = "📘📗📙📕📓📒🧪🧬🔭🧭🛰️🚀🎙️🎧🧠💡🗂️📊📈🌿🌍⚙️🧩🏛️⚖️💼🩺🎨🎬📜🕰️🐍🦀🔬🧮🎓🏗️🍳🌌".match(/\p{Extended_Pictographic}\uFE0F?/gu);
  modal(`<h3>Choose an icon</h3><div class="grid" style="grid-template-columns:repeat(10,1fr);gap:6px;margin-top:14px">
    ${set.map(e => `<button class="icon-btn" style="font-size:24px;width:46px;height:46px" data-e="${e}">${e}</button>`).join("")}</div>`);
  $$("[data-e]", $("#modal")).forEach(b => b.onclick = async () => {
    await api(`/api/nb/${S.nb.id}`, { method: "PATCH", body: { emoji: b.dataset.e } });
    S.nb.emoji = b.dataset.e; renderTitle(); renderChat(); closeModal();
  });
};

// panels collapse
$$("[data-collapse]").forEach(b => b.onclick = () => {
  const p = document.getElementById(b.dataset.collapse);
  p.classList.toggle("collapsed");
  $("#workspace").classList.toggle(p.id === "sourcesPanel" ? "src-collapsed" : "studio-collapsed", p.classList.contains("collapsed"));
});

// ---------------------------------------------------------------- sources panel
const KIND = { pdf: "PDF", url: "WEB", youtube: "▶", text: "TXT", paste: "TXT", markdown: "MD", docx: "DOC", odt: "ODT", rtf: "RTF", epub: "EPUB", note: "✎", html: "HTM", pptx: "PPT" };

function renderSources() {
  const body = $("#sourcesBody");
  if (S.left) return renderSourceViewer();
  const srcs = S.nb.sources;
  const all = srcs.length && srcs.every(s => s.enabled);
  body.innerHTML = `
    <div class="add-row"><button class="pill" id="addSrc">＋ Add</button></div>
    ${srcs.length ? `
      <div class="select-all"><span>Select all sources</span><input type="checkbox" id="selAll" ${all ? "checked" : ""}></div>
      ${srcs.map(s => `
        <div class="src" data-src="${s.id}" title="${esc(s.title)}">
          <span class="kind k-${s.kind}">${KIND[s.kind] || "TXT"}</span>
          <span class="name">${esc(s.title)}</span>
          ${!s.summary && Date.now() / 1000 - s.added < 600 ? `<span class="pending" title="Writing source guide…"></span>` : ""}
          <button class="icon-btn x" data-rm="${s.id}" title="Remove source">✕</button>
          <input type="checkbox" data-en="${s.id}" ${s.enabled ? "checked" : ""} title="Use this source">
        </div>`).join("")}`
    : `<div class="empty"><div class="big">📄</div><p>Saved sources will appear here.</p>
         <p style="font-size:12.5px">Add PDFs, websites, YouTube videos, Word or EPUB files, or paste text.</p></div>`}`;
  $("#addSrc").onclick = openAddSources;
  const sa = $("#selAll");
  if (sa) sa.onchange = async () => {
    await api(`/api/nb/${S.nb.id}/sources/all`, { method: "PATCH", body: { enabled: sa.checked } });
    srcs.forEach(s => s.enabled = sa.checked); renderSources(); updateSrcCount();
  };
  $$("[data-en]", body).forEach(c => {
    c.onclick = e => e.stopPropagation();
    c.onchange = async () => {
      await api(`/api/nb/${S.nb.id}/sources/${c.dataset.en}`, { method: "PATCH", body: { enabled: c.checked } });
      srcs.find(s => s.id === c.dataset.en).enabled = c.checked; renderSources(); updateSrcCount();
    };
  });
  $$("[data-rm]", body).forEach(b => b.onclick = async e => {
    e.stopPropagation();
    const s = srcs.find(s => s.id === b.dataset.rm);
    if (!confirm(`Remove “${s.title}”?`)) return;
    await api(`/api/nb/${S.nb.id}/sources/${s.id}`, { method: "DELETE" });
    await reloadNb(); renderSources(); renderChat(); ensureOverview();
  });
  $$("[data-src]", body).forEach(r => r.onclick = () => openSource(r.dataset.src));
  updateSrcCount();
}

function updateSrcCount() {
  const n = S.nb.sources.filter(s => s.enabled).length;
  $("#srcCount").textContent = `${n} source${n === 1 ? "" : "s"}`;
}

async function openSource(id, start, end) {
  const panel = $("#sourcesPanel");
  if (panel.classList.contains("collapsed")) $('[data-collapse="sourcesPanel"]').click();
  S.left = { sourceId: id, start, end, data: null };
  $("#sourcesBody").innerHTML = `<div class="status-line"><span class="spinner"></span> Opening…</div>`;
  try { S.left.data = await api(`/api/nb/${S.nb.id}/sources/${id}`); }
  catch (e) { toast(e.message, true); S.left = null; return renderSources(); }
  renderSourceViewer();
}

function renderSourceViewer() {
  const { data, start, end } = S.left;
  if (!data) return;
  const s = data.source, text = data.text;
  // highlight the cited passage (offsets are bytes from Rust; map to JS string indices)
  let html;
  if (start != null && end != null) {
    const enc = new TextEncoder().encode(text), dec = new TextDecoder();
    const a = dec.decode(enc.slice(0, start)), b = dec.decode(enc.slice(start, end)), c = dec.decode(enc.slice(end));
    html = `${esc(a)}<mark id="hl">${esc(b)}</mark>${esc(c)}`;
  } else html = esc(text);
  $("#sourcesBody").innerHTML = `
    <div class="viewer-head"><button class="icon-btn" id="backSrc" title="Back to sources">←</button><span class="t" title="${esc(s.title)}">${esc(s.title)}</span></div>
    ${s.origin && /^https?:/.test(s.origin) ? `<div class="origin"><a href="${esc(s.origin)}" target="_blank" rel="noopener">${esc(s.origin)}</a></div>` : ""}
    <div class="guide">
      <h4>✦ Source guide <span style="flex:1"></span><button class="icon-btn" id="regenGuide" title="Rewrite the guide" style="width:26px;height:26px;font-size:13px">↻</button></h4>
      ${s.summary ? `<p>${esc(s.summary)}</p><div class="topics">${s.topics.map(t => `<button class="topic">${esc(t)}</button>`).join("")}</div>`
                  : `<div class="status-line"><span class="spinner"></span> Writing a summary of this source…</div>`}
    </div>
    <div class="source-text">${html}</div>`;
  $("#backSrc").onclick = () => { S.left = null; renderSources(); };
  $$(".topic", $("#sourcesBody")).forEach(t => t.onclick = () => ask(`Discuss what this source says about ${t.textContent}.`));
  $("#regenGuide").onclick = async () => {
    const r = await api(`/api/nb/${S.nb.id}/sources/${s.id}/guide`, { method: "POST" });
    s.summary = ""; renderSourceViewer();
    await followJob(r.job, ev => { if (ev.t === "error") toast(ev.msg, true); });
    await reloadNb(); if (S.left?.sourceId === s.id) openSource(s.id, start, end);
  };
  const hl = $("#hl");
  if (hl) hl.scrollIntoView({ block: "center" });
}

let guideTimer = null;
function pollGuides() {
  clearTimeout(guideTimer);
  const waiting = () => S.nb && S.nb.sources.some(s => !s.summary && Date.now() / 1000 - s.added < 600);
  if (!waiting()) return;
  guideTimer = setTimeout(async () => {
    if (!S.nb) return;
    const before = JSON.stringify(S.nb.sources.map(s => s.summary));
    const fresh = await api(`/api/nb/${S.nb.id}`).catch(() => null);
    if (!fresh || fresh.id !== S.nb?.id) return;
    S.nb.sources = fresh.sources;
    if (JSON.stringify(S.nb.sources.map(s => s.summary)) !== before) {
      if (S.left) { const cur = S.nb.sources.find(s => s.id === S.left.sourceId); if (cur && S.left.data) { S.left.data.source = cur; renderSourceViewer(); } }
      else renderSources();
    }
    pollGuides();
  }, 3000);
}

// add sources dialog
function openAddSources() {
  modal(`
    <h3>Add sources</h3>
    <p class="sub">Sources ground everything in this notebook: chat answers cite them and the Studio builds from them.</p>
    <div class="drop" id="drop">
      <div class="big">⇪</div>
      <div><b>Upload sources</b></div>
      <div>Drag & drop or <a href="#" id="pick">choose files</a> to upload</div>
      <div style="font-size:12px;margin-top:6px">PDF, .txt, Markdown, Word (.docx), EPUB, ODT, RTF, HTML, PPTX</div>
      <input type="file" id="files" multiple hidden accept=".pdf,.txt,.md,.markdown,.docx,.odt,.rtf,.epub,.html,.htm,.pptx,.csv,.json,.org,.rst">
    </div>
    <div class="src-types">
      <div class="src-type"><h5>🔗 Website or YouTube</h5>
        <textarea id="urlIn" rows="3" placeholder="Paste one or more links"></textarea>
        <div style="text-align:right;margin-top:8px"><button class="pill" id="addUrl">Insert</button></div></div>
      <div class="src-type"><h5>📋 Paste text</h5>
        <input type="text" id="pasteTitle" placeholder="Title (optional)" style="margin-bottom:6px">
        <textarea id="pasteIn" rows="2" placeholder="Paste copied text here"></textarea>
        <div style="text-align:right;margin-top:8px"><button class="pill" id="addPaste">Insert</button></div></div>
    </div>
    <div class="progress-list" id="prog"></div>
    <div class="foot"><button class="pill" id="doneAdd">Done</button></div>`);
  const prog = $("#prog");
  let added = 0;
  const line = (txt) => { const d = document.createElement("div"); d.innerHTML = `<span class="spinner"></span><span>${esc(txt)}</span>`; prog.append(d); return d; };
  const finish = (d, r) => {
    added += r.added.length;
    d.innerHTML = [
      ...r.added.map(s => `<div>✅ ${esc(s.title)}</div>`),
      ...r.errors.map(e => `<div style="color:var(--bad)">⚠ ${esc(e)}</div>`),
    ].join("") || "<div>Nothing added</div>";
    d.style.display = "block";
  };
  const fail = (d, e) => { d.innerHTML = `<span style="color:var(--bad)">⚠ ${esc(e.message)}</span>`; };
  const upload = async files => {
    if (!files.length) return;
    const fd = new FormData();
    for (const f of files) fd.append("file", f, f.name);
    const d = line(`Reading ${files.length} file${files.length > 1 ? "s" : ""}…`);
    try { finish(d, await api(`/api/nb/${S.nb.id}/sources/upload`, { method: "POST", body: fd })); } catch (e) { fail(d, e); }
  };
  const drop = $("#drop");
  $("#pick").onclick = e => { e.preventDefault(); $("#files").click(); };
  drop.onclick = e => { if (e.target === drop) $("#files").click(); };
  $("#files").onchange = e => upload([...e.target.files]);
  drop.ondragover = e => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove("over"); upload([...e.dataTransfer.files]); };
  $("#addUrl").onclick = async () => {
    const url = $("#urlIn").value.trim(); if (!url) return;
    $("#urlIn").value = "";
    const d = line(/youtu/.test(url) ? "Fetching the video transcript…" : "Reading the page…");
    try { finish(d, await api(`/api/nb/${S.nb.id}/sources/url`, { method: "POST", body: { url } })); } catch (e) { fail(d, e); }
  };
  $("#addPaste").onclick = async () => {
    const text = $("#pasteIn").value; if (!text.trim()) return;
    const d = line("Adding text…");
    try { finish(d, await api(`/api/nb/${S.nb.id}/sources/text`, { method: "POST", body: { title: $("#pasteTitle").value, text } })); $("#pasteIn").value = ""; $("#pasteTitle").value = ""; }
    catch (e) { fail(d, e); }
  };
  $("#doneAdd").onclick = closeModal;
  MODAL_CLOSE = async () => {
    if (!added || !S.nb) return;
    await reloadNb(); renderSources(); renderChat(); ensureOverview(); pollGuides();
  };
}

// ---------------------------------------------------------------- chat
function renderChat() {
  renderOverview();
  const box = $("#messages");
  box.innerHTML = S.nb.chat.map((m, i) => msgHTML(m, `h${i}`)).join("");
  bindMsgTools(box);
  renderSuggestions();
  updateSrcCount();
  scrollChat(true);
}

let OVERVIEW_LIVE = null; // streaming text while the overview is written
function renderOverview() {
  const ov = $("#overview"), nb = S.nb;
  if (!nb.sources.length) {
    ov.innerHTML = `<div class="empty" style="padding-top:12vh"><div class="big">⇪</div>
      <h2 style="font-weight:500;color:var(--text)">Add a source to get started</h2>
      <p><button class="pill primary" id="ovUpload">Upload a source</button></p></div>`;
    $("#ovUpload").onclick = openAddSources;
    return;
  }
  let summary = nb.overview.summary;
  let live = false;
  if (OVERVIEW_LIVE != null) {
    live = true;
    // show the summary as it streams, whatever layout the model chose
    const body = OVERVIEW_LIVE.split(/\n[*#\s]*QUESTIONS/i)[0].split("\n")
      .filter(l => !/^\s*\**(EMOJI|TITLE):/i.test(l)).filter((l, i, arr) => !(i === arr.findIndex(x => x.trim()) && l.trim().length < 90 && /\*\*.*\*\*\s*$|^\W/.test(l.trim())));
    summary = body.join("\n").replace(/\**SUMMARY:\**\s*/i, "").trim();
  }
  ov.innerHTML = `
    <div class="ov-emoji">${esc(nb.emoji)}</div>
    <div class="ov-title">${esc(nb.title)}</div>
    <div class="ov-meta">${nb.sources.length} source${nb.sources.length === 1 ? "" : "s"}</div>
    <div class="ov-summary md ${live ? "caret" : ""}">${summary ? md(summary) : live ? `<span class="shimmer">Reading your sources…</span>` : ""}</div>
    ${summary && !live ? `<div class="ov-actions">
      <button class="pill" id="ovNote">📌 Save to note</button>
      <button class="pill" id="ovAudio">🎧 Audio Overview</button>
      <button class="pill" id="ovMind">🧠 Mind map</button></div>` : ""}`;
  if (summary && !live) {
    $("#ovNote").onclick = () => saveNote(`${nb.title} — overview`, summary);
    $("#ovAudio").onclick = () => startStudio("audio", {});
    $("#ovMind").onclick = () => startStudio("mindmap", {});
  }
}

let overviewRunning = false;
async function ensureOverview() {
  if (!S.nb?.sources.length || overviewRunning) return;
  const nbId = S.nb.id;
  const r = await api(`/api/nb/${nbId}/overview`, { method: "POST" }).catch(() => ({}));
  if (!r.job) return;
  overviewRunning = true;
  OVERVIEW_LIVE = "";
  const draw = rafThrottle(() => { if (S.nb?.id === nbId) renderOverview(); });
  draw();
  const end = await followJob(r.job, ev => { if (ev.t === "delta") { OVERVIEW_LIVE += ev.text; draw(); } });
  OVERVIEW_LIVE = null;
  overviewRunning = false;
  if (end.t === "error") toast(`Overview: ${end.msg}`, true);
  if (S.nb?.id === nbId) { await reloadNb(); renderTitle(); renderOverview(); renderSuggestions(); }
}

function renderSuggestions() {
  const sug = $("#suggestions");
  const qs = S.nb.overview.questions || [];
  sug.innerHTML = qs.map(q => `<button>${esc(q)}</button>`).join("");
  $$("button", sug).forEach(b => b.onclick = () => ask(b.textContent));
}

function msgHTML(m, key) {
  if (m.role === "user") return `<div class="msg user"><div class="bubble">${esc(m.content)}</div></div>`;
  return `<div class="msg ai" data-key="${key}">
    <div class="body md">${md(m.content, citeCtx(key, m.citations))}</div>
    <div class="tools">
      <button class="pill" data-act="note">📌 Save to note</button>
      <button class="pill" data-act="copy" title="Copy">⧉</button>
      <button class="pill" data-act="speak" title="Read aloud">🔊</button>
    </div></div>`;
}

function bindMsgTools(root) {
  $$(".msg.ai", root).forEach(el => {
    const get = () => {
      const k = el.dataset.key;
      if (k.startsWith("h")) return S.nb.chat[+k.slice(1)]?.content || "";
      return el._content || "";
    };
    $$("[data-act]", el).forEach(b => b.onclick = () => {
      const t = get();
      if (b.dataset.act === "note") saveNote("", t, true);
      if (b.dataset.act === "copy") { navigator.clipboard.writeText(t.replace(/\[\d+\]/g, "")); toast("Copied"); }
      if (b.dataset.act === "speak") speakText(t, b);
    });
  });
}

function scrollChat(force) {
  const sc = $("#chatScroll");
  if (force || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 160) sc.scrollTop = sc.scrollHeight;
}

const askBox = $("#ask");
askBox.addEventListener("input", () => { askBox.style.height = "auto"; askBox.style.height = Math.min(180, askBox.scrollHeight) + "px"; });
askBox.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#composer").requestSubmit(); } });
$("#composer").onsubmit = e => {
  e.preventDefault();
  if (S.chatBusy) { S.chatBusy.abort(); return; }
  const q = askBox.value.trim();
  if (q) { askBox.value = ""; askBox.style.height = "auto"; ask(q); }
};
$("#clearChat").onclick = async () => {
  if (!S.nb.chat.length || !confirm("Delete the chat history for this notebook?")) return;
  await api(`/api/nb/${S.nb.id}/chat`, { method: "DELETE" });
  S.nb.chat = []; renderChat();
};

async function ask(q) {
  if (!S.nb) return;
  if ($("#workspace").classList.contains("studio-full")) setStudioWidth("wide");
  if (S.chatBusy) S.chatBusy.abort();
  const box = $("#messages");
  box.insertAdjacentHTML("beforeend", `<div class="msg user"><div class="bubble">${esc(q)}</div></div>`);
  const key = `l${Date.now()}`;
  const el = document.createElement("div");
  el.className = "msg ai"; el.dataset.key = key;
  el.innerHTML = `<div class="body md"><span class="typing"><i></i><i></i><i></i></span></div>`;
  box.append(el);
  scrollChat(true);
  const ctrl = new AbortController();
  S.chatBusy = ctrl;
  const send = $("#sendBtn"); send.classList.add("stop"); send.textContent = "■"; send.title = "Stop";
  let text = "", cites = [], error = null;
  const body = $(".body", el);
  const draw = rafThrottle(() => { body.innerHTML = md(text, citeCtx(key, cites)); body.classList.add("caret"); scrollChat(); });
  try {
    const resp = await fetch(`/api/nb/${S.nb.id}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: q }), signal: ctrl.signal });
    if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).error || resp.statusText);
    await readSSE(resp, ev => {
      if (ev.t === "cites") cites = ev.cites;
      else if (ev.t === "delta") { text += ev.text; draw(); }
      else if (ev.t === "error") error = ev.msg;
    });
  } catch (e) { if (e.name !== "AbortError") error = e.message; }
  S.chatBusy = null; send.classList.remove("stop"); send.textContent = "➤"; send.title = "Send";
  await new Promise(r => requestAnimationFrame(r));
  const replaced = document.createElement("div");
  replaced.innerHTML = text ? msgHTML({ role: "assistant", content: text, citations: cites }, key) : `<div class="msg ai"><div class="body"></div></div>`;
  const fresh = replaced.firstElementChild;
  fresh._content = text;
  if (error) fresh.querySelector(".body").insertAdjacentHTML("beforeend", `<p class="err">⚠ ${esc(error)}</p>`);
  el.replaceWith(fresh);
  bindMsgTools(box);
  scrollChat();
  // keep local history in sync with what the server saved
  if (text.trim()) {
    S.nb.chat.push({ role: "user", content: q, citations: [] }, { role: "assistant", content: text, citations: cites });
    if (S.settings?.speak_answers) speakText(text, $('[data-act="speak"]', fresh));
  }
}

// citation popover + click-through
const pop = $("#citePop");
document.addEventListener("mouseover", e => {
  const c = e.target.closest(".cite");
  if (!c) return;
  const cite = CITES[c.dataset.k]?.get(+c.dataset.n);
  if (!cite) return;
  pop.innerHTML = `<div class="ps">${esc(cite.source_title)}</div><div class="pt">${esc(cite.text)}</div>`;
  pop.hidden = false;
  const r = c.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left - w / 2)) + "px";
  pop.style.top = (r.top - h - 8 > 8 ? r.top - h - 8 : r.bottom + 8) + "px";
});
document.addEventListener("mouseout", e => { if (e.target.closest(".cite") && !e.relatedTarget?.closest?.("#citePop")) pop.hidden = true; });
pop.addEventListener("mouseleave", () => pop.hidden = true);
document.addEventListener("click", e => {
  const c = e.target.closest(".cite");
  if (!c) return;
  const cite = CITES[c.dataset.k]?.get(+c.dataset.n);
  if (cite) { pop.hidden = true; openSource(cite.source_id, cite.start, cite.end); }
});

// ---------------------------------------------------------------- voices / read aloud
function voiceName(id) {
  const [eng, n] = (id || "").includes(":") ? id.split(":") : ["chatterbox", id || ""];
  let w = n.split("_")[0];
  if (eng === "kokoro") w = n.split("_").at(-1);
  if (w === "default") return "Alex";
  return w.charAt(0).toUpperCase() + w.slice(1);
}

function stopSpeaking() {
  if (S.speaking) { S.speaking.stop = true; S.speaking.audio?.pause(); S.speaking.btn && (S.speaking.btn.textContent = "🔊"); S.speaking = null; }
}

async function speakText(text, btn) {
  if (S.speaking && S.speaking.btn === btn) return stopSpeaking();
  stopSpeaking();
  const voice = S.settings?.settings?.narrator || "chatterbox:sarah_clear";
  const clean = text.replace(/\[\d+\]/g, "").replace(/[#*_`>|]/g, "");
  const parts = clean.split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(s => /\w/.test(s));
  // group short sentences so each request has some substance
  const chunks = [];
  for (const p of parts) { if (chunks.length && (chunks.at(-1) + " " + p).length < 220) chunks[chunks.length - 1] += " " + p; else chunks.push(p); }
  const me = { stop: false, btn, audio: null };
  S.speaking = me;
  if (btn) btn.textContent = "■";
  const fetchOne = t => api("/api/tts", { method: "POST", body: { voice, text: t } });
  let next = chunks.length ? fetchOne(chunks[0]) : null;
  for (let i = 0; i < chunks.length && !me.stop; i++) {
    let blob;
    try { blob = await next; } catch (e) { toast(`Voice: ${e.message}`, true); break; }
    next = i + 1 < chunks.length ? fetchOne(chunks[i + 1]) : null; // synthesise the next piece while this one plays
    if (me.stop) break;
    me.audio = new Audio(URL.createObjectURL(blob));
    await new Promise(res => { me.audio.onended = res; me.audio.onerror = res; me.audio.play().catch(res); });
  }
  if (S.speaking === me) stopSpeaking();
}

// ---------------------------------------------------------------- notes
async function saveNote(title, body, fromChat = false) {
  const n = await api(`/api/nb/${S.nb.id}/notes`, { method: "POST", body: { title, body, from_chat: fromChat } });
  S.nb.notes.unshift(n);
  toast("Saved to notes");
  if (!S.studio) renderStudio();
}

// ---------------------------------------------------------------- studio
const TILES = [
  { kind: "audio", icon: "🎧", label: "Audio Overview" },
  { kind: "video", icon: "🎬", label: "Video Overview" },
  { kind: "mindmap", icon: "🧠", label: "Mind Map" },
  { kind: "report", icon: "📄", label: "Reports" },
  { kind: "flashcards", icon: "🗂️", label: "Flashcards" },
  { kind: "quiz", icon: "✅", label: "Quiz" },
  { kind: "infographic", icon: "📊", label: "Infographic" },
  { kind: "slides", icon: "🖼️", label: "Slide Deck" },
  { kind: "table", icon: "▦", label: "Data Table" },
];
const tileOf = k => TILES.find(t => t.kind === k) || TILES[3];
const TILE_BG = { audio: "--t-audio", video: "--t-video", mindmap: "--t-mind", report: "--t-report", flashcards: "--t-flash", quiz: "--t-quiz", infographic: "--t-info", slides: "--t-slides", table: "--t-table" };
const TILE_DESC = {
  video: "Narrated slideshow", mindmap: "See how ideas connect", report: "Briefings, guides, FAQs",
  flashcards: "Drill the key facts", quiz: "Test what you know", infographic: "One-page visual summary",
  slides: "Presentation deck", table: "Structured data, CSV",
};
// line icons (24×24, stroke = currentColor) — crisper and more consistent than emoji
const ICON_PATHS = {
  audio: '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4" height="6" rx="1.5"/><rect x="17" y="14" width="4" height="6" rx="1.5"/>',
  video: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5v5l4.5-2.5z" fill="currentColor"/>',
  mindmap: '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="5.5" r="2.5"/><circle cx="18" cy="12" r="2.5"/><circle cx="18" cy="18.5" r="2.5"/><path d="M8.5 12h7M8 10.5l7.8-4M8 13.5l7.8 4"/>',
  report: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 12h6M10 16h6"/>',
  flashcards: '<rect x="3" y="7" width="14" height="13" rx="2"/><path d="M7 4h12a2 2 0 0 1 2 2v10"/>',
  quiz: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6"/><circle cx="12" cy="17" r=".6" fill="currentColor"/>',
  infographic: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  slides: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v4M8 20h8M7 9h6M7 12h4"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16"/>',
  note: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  pencil: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  play: '<path d="M8 5v14l11-7z" fill="currentColor"/>',
  sparkle: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>',
};
const icon = (k, size = 20) => `<svg class="ico-svg" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[k] || ICON_PATHS.report}</svg>`;

let VIEW = null;
function setStudioWidth(mode) {
  const ws = $("#workspace");
  ws.classList.toggle("studio-wide", mode === "wide" || mode === "full");
  ws.classList.toggle("studio-full", mode === "full");
  $("#studioExpand").hidden = !mode;
  $("#studioExpand").textContent = mode === "full" ? "⤡" : "⤢";
}
$("#studioExpand").onclick = () => setStudioWidth($("#workspace").classList.contains("studio-full") ? "wide" : "full");

function renderStudio() {
  if (VIEW && (!S.studio || S.studio.output !== VIEW.o?.id)) { VIEW.destroy?.(); VIEW = null; }
  if (S.studio?.output) return renderOutputView();
  if (S.studio?.note) return renderNoteView();
  setStudioWidth(null);
  $("#studioHeading").textContent = "Studio";
  const body = $("#studioBody");
  const items = [
    ...S.nb.outputs.map(o => ({ t: "o", o, at: o.created })),
    ...S.nb.notes.map(n => ({ t: "n", n, at: n.created })),
  ].sort((a, b) => b.at - a.at);
  const st = S.settings?.settings;
  const hosts = st ? `${voiceName(st.host_a)} & ${voiceName(st.host_b)}` : "Two AI hosts";
  const engine = st ? (st.host_a.split(":")[0] === "kokoro" ? "Kokoro" : st.host_a.split(":")[0] === "pocket" ? "Pocket" : "Chatterbox Turbo") : "your voices";
  const busy = S.nb.outputs.filter(o => (LIVE[o.id]?.status || o.status) === "generating").length;
  body.innerHTML = `
    <div class="studio-label">Create</div>
    <div class="hero" data-tile="audio">
      <div class="hero-eq" aria-hidden="true">${Array.from({ length: 22 }, (_, i) => `<i style="animation-delay:${(i * 137) % 900}ms;height:${30 + (i * 53) % 60}%"></i>`).join("")}</div>
      <div class="hero-top"><span class="hero-badge">${icon("audio", 18)}</span><span class="hero-kicker">Audio Overview</span></div>
      <div class="hero-title">Turn your sources into a podcast</div>
      <div class="hero-sub">${esc(hosts)} · ${esc(engine)}</div>
      <div class="hero-actions">
        <button class="hero-go" data-go="audio">${icon("play", 14)} Generate</button>
        <button class="hero-alt" data-edit="audio">${icon("pencil", 14)} Customize</button>
      </div>
    </div>
    <div class="tiles">${TILES.filter(t => t.kind !== "audio").map(t => `
      <button class="tile k-${t.kind}" data-tile="${t.kind}">
        <span class="tile-ico">${icon(t.kind)}</span>
        <span class="tile-txt"><span class="tl">${t.label}</span><span class="td">${TILE_DESC[t.kind]}</span></span>
        <span class="edit" data-edit="${t.kind}" title="Customize">${icon("pencil", 14)}</span></button>`).join("")}</div>
    <div class="studio-label lib">Library ${items.length ? `<span class="count">${items.length}</span>` : ""}${busy ? `<span class="busy"><span class="dot"></span>${busy} generating</span>` : ""}</div>
    ${items.length ? `<div class="library">${items.map(it => it.t === "o" ? outItemHTML(it.o) : noteItemHTML(it.n)).join("")}</div>`
      : `<div class="outputs-empty"><span class="empty-ico">${icon("sparkle", 26)}</span><b>Studio output will be saved here</b>
         <span>After adding sources, pick a tool above to make an Audio Overview, study guide, mind map and more.</span></div>`}
    <div class="note-fab"><button class="pill" id="addNote">${icon("note", 16)} Add note</button></div>`;
  $$("[data-tile]", body).forEach(b => b.onclick = e => {
    const k = b.dataset.tile;
    if (e.target.closest("[data-edit]") || k === "report") return customize(k);
    if (k === "audio" && !e.target.closest("[data-go]")) return; // the hero card acts only through its buttons
    startStudio(k, {});
  });
  $$("[data-out]", body).forEach(r => r.onclick = e => {
    if (e.target.closest("[data-del-out]")) return;
    S.studio = { output: r.dataset.out }; renderStudio();
  });
  $$("[data-del-out]", body).forEach(b => b.onclick = async () => {
    const o = S.nb.outputs.find(o => o.id === b.dataset.delOut);
    if (!confirm(`Delete “${o.title}”?`)) return;
    if (o.job && o.status === "generating") api(`/api/jobs/${o.job}/cancel`, { method: "POST" });
    await api(`/api/nb/${S.nb.id}/outputs/${o.id}`, { method: "DELETE" });
    S.nb.outputs = S.nb.outputs.filter(x => x.id !== o.id); renderStudio();
  });
  $$("[data-note]", body).forEach(r => r.onclick = () => { S.studio = { note: r.dataset.note }; renderStudio(); });
  $("#addNote").onclick = async () => {
    const n = await api(`/api/nb/${S.nb.id}/notes`, { method: "POST", body: { title: "New note", body: "" } });
    S.nb.notes.unshift(n); S.studio = { note: n.id }; renderStudio();
  };
}

function outItemHTML(o) {
  const t = tileOf(o.kind), live = LIVE[o.id];
  const status = live?.status || o.status;
  const title = live?.title || o.title;
  let sub;
  if (status === "generating") {
    const segs = live?.segments?.length || 0;
    sub = `<span class="shimmer">${o.kind === "audio" || o.kind === "video" ? (segs ? `Speaking… ${segs} line${segs > 1 ? "s" : ""} ready — open to listen` : "Writing the script…") : "Generating… open for a live preview"}</span>`;
  } else if (status === "error") sub = `<span style="color:var(--bad)">⚠ ${esc(o.error || live?.error || "Failed")}</span>`;
  else {
    const dur = (o.segments || []).reduce((a, s) => a + s.seconds, 0);
    sub = `${t.label}${dur ? ` · ${fmtTime(dur)}` : ""} · ${ago(o.created)}`;
  }
  return `<div class="out-item ${status}" data-out="${o.id}">
    <span class="oi k-${o.kind}">${icon(o.kind, 18)}</span>
    <span class="ot"><b>${esc(title)}</b><span>${sub}</span></span>
    ${status === "ready" && (o.kind === "audio" || o.kind === "video") ? `<span class="oplay" title="Open player">${icon("play", 14)}</span>` : ""}
    <button class="icon-btn x" data-del-out="${o.id}" title="Delete">${icon("trash", 16)}</button>
    ${status === "generating" ? `<span class="oprog"></span>` : ""}</div>`;
}
function noteItemHTML(n) {
  return `<div class="out-item" data-note="${n.id}">
    <span class="oi k-note">${icon(n.from_chat ? "chat" : "note", 18)}</span>
    <span class="ot"><b>${esc(n.title)}</b><span>${n.from_chat ? "Saved response" : "Note"} · ${ago(n.created)}</span></span></div>`;
}

const refreshStudioList = rafThrottle(() => { if (S.nb && !S.studio) renderStudio(); });

async function startStudio(kind, options) {
  if (!S.nb.sources.some(s => s.enabled)) { toast("Add or select a source first", true); return; }
  try {
    const r = await api(`/api/nb/${S.nb.id}/studio`, { method: "POST", body: { kind, options } });
    S.nb.outputs.unshift(r.output);
    attachOutput(r.output);
    S.studio = { output: r.output.id };
    const sp = $("#studioPanel");
    if (sp.classList.contains("collapsed")) $('[data-collapse="studioPanel"]').click();
    renderStudio();
  } catch (e) { toast(e.message, true); }
}

/** Follow a generating output's job and keep LIVE[o.id] current. */
function attachOutput(o) {
  if (LIVE[o.id]?.attached) return;
  const L = LIVE[o.id] = { text: "", segments: [], status: "generating", title: o.title, error: "", full: false, attached: true, msg: "" };
  const nbId = S.nb.id;
  const tick = rafThrottle(() => {
    if (VIEW?.o?.id === o.id) VIEW.update();
    refreshStudioList();
  });
  followJob(o.job, ev => {
    if (ev.t === "delta") L.text += ev.text;
    else if (ev.t === "segment") L.segments.push(ev.segment);
    else if (ev.t === "title") L.title = ev.title;
    else if (ev.t === "status") L.msg = ev.msg;
    else if (ev.t === "full") L.full = true;
    else if (ev.t === "error") { L.status = "error"; L.error = ev.msg; }
    else if (ev.t === "done") L.status = "ready";
    tick();
  }).then(async end => {
    if (end.t === "lost") { L.status = "error"; L.error = "Lost the live stream (was Quire restarted?)"; }
    if (S.nb?.id !== nbId) return;
    await reloadNb();
    const fresh = S.nb.outputs.find(x => x.id === o.id);
    if (fresh) { L.title = fresh.title; if (fresh.status !== "generating") L.status = fresh.status; if (fresh.error) L.error = fresh.error; }
    if (L.status === "error") toast(`${tileOf(o.kind).label}: ${L.error}`, true);
    if (VIEW?.o?.id === o.id && fresh) { VIEW.o = fresh; VIEW.update(); }
    refreshStudioList();
  });
}

/** Current content of an output: live stream if attached, else what's saved. */
function dataOf(o) {
  const L = LIVE[o.id];
  if (L && (L.status === "generating" || L.text.length >= (o.text || "").length)) {
    return { text: L.text, segments: L.segments, status: L.status, title: L.title, error: L.error, full: L.full || o.status === "ready", msg: L.msg };
  }
  return { text: o.text || "", segments: o.segments || [], status: o.status, title: o.title, error: o.error, full: o.status === "ready", msg: "" };
}

function stripTitle(text) { return text.replace(/^\s*TITLE:.*\n?/m, ""); }

// customize dialog
const AUDIO_FORMATS = [
  { v: "deep_dive", b: "Deep Dive", s: "A lively conversation between two hosts, unpacking and connecting topics" },
  { v: "brief", b: "Brief", s: "A bite-sized overview to help you grasp the core ideas quickly" },
  { v: "critique", b: "Critique", s: "An expert review offering constructive feedback on your material" },
  { v: "debate", b: "Debate", s: "A thoughtful debate illuminating different perspectives" },
];
const REPORTS = [
  { v: "custom", b: "Create your own", s: "Describe the structure, style and tone" },
  { v: "briefing", b: "Briefing Doc", s: "Overview of your sources with key insights and quotes" },
  { v: "study_guide", b: "Study Guide", s: "Short-answer quiz, essay questions and glossary" },
  { v: "faq", b: "FAQ", s: "The questions a reader would ask, answered" },
  { v: "blog", b: "Blog Post", s: "Insightful takeaways in a readable article" },
  { v: "timeline", b: "Timeline", s: "Events in order, plus a cast of characters" },
];

function voiceSelect(id, value) {
  const groups = {};
  for (const v of S.voices) (groups[v.engine] ||= []).push(v);
  const names = { chatterbox: "Chatterbox Turbo", kokoro: "Kokoro", pocket: "Pocket" };
  return `<div class="voice-row"><select id="${id}">${Object.entries(groups).map(([g, vs]) =>
    `<optgroup label="${names[g] || g}">${vs.map(v => `<option value="${v.id}" ${v.id === value ? "selected" : ""}>${esc(v.label.split(" · ")[0])}</option>`).join("")}</optgroup>`).join("")}</select>
    <button class="pill" type="button" data-preview="${id}" title="Hear this voice">▶</button></div>`;
}
function bindVoicePreviews(root) {
  $$("[data-preview]", root).forEach(b => b.onclick = async () => {
    const id = $("#" + b.dataset.preview).value;
    b.disabled = true; b.textContent = "…";
    try {
      const blob = await api("/api/tts", { method: "POST", body: { voice: id, text: `Hi, I'm ${voiceName(id)}. This is how I'll sound in your overviews.` } });
      const a = new Audio(URL.createObjectURL(blob)); await a.play();
    } catch (e) { toast(`Voice: ${e.message}`, true); }
    b.disabled = false; b.textContent = "▶";
  });
}

async function ensureVoices() {
  if (!S.voices.length) S.voices = await api("/api/voices").catch(() => []);
  if (!S.settings) { S.settings = await api("/api/settings").catch(() => null); }
}

async function customize(kind) {
  await ensureVoices();
  const st = S.settings?.settings || {};
  const t = tileOf(kind);
  const choice = (name, list, val) => `<div class="choices" data-group="${name}">${list.map(c =>
    `<button type="button" class="choice ${c.v === val ? "on" : ""}" data-v="${c.v}"><b>${c.b}</b><span>${c.s}</span></button>`).join("")}</div>`;
  const seg = (name, list, val) => `<div class="seg" data-group="${name}">${list.map(([v, l]) => `<button type="button" data-v="${v}" class="${v === val ? "on" : ""}">${l}</button>`).join("")}</div>`;
  let inner = "";
  const sourcesPick = `<label class="f">Sources</label><div style="color:var(--muted);font-size:13px">Uses the ${S.nb.sources.filter(s => s.enabled).length} selected source(s) — change the checkboxes in the Sources panel.</div>`;
  if (kind === "audio") inner = `
    <label class="f">Format</label>${choice("format", AUDIO_FORMATS, "deep_dive")}
    <label class="f">Length</label>${seg("length", [["short", "Shorter"], ["default", "Default"], ["long", "Longer"]], "default")}
    <label class="f">Host voices</label>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">${voiceSelect("vA", st.host_a)}${voiceSelect("vB", st.host_b)}</div>
    <label class="f">What should the AI hosts focus on in this episode?</label>
    <textarea id="prompt" rows="3" placeholder="Things to try: focus on a specific source (“only cover the article about Italy”), a topic (“just discuss the novel's main character”), or an audience (“explain to someone new to biology”)."></textarea>`;
  else if (kind === "video") inner = `
    <label class="f">Narrator</label>${voiceSelect("vN", st.narrator)}
    <label class="f">What should the video focus on?</label>
    <textarea id="prompt" rows="3" placeholder="e.g. “an explainer for high-school students”, “only the methods section”"></textarea>`;
  else if (kind === "report") inner = `
    <label class="f">Format</label>${choice("style", REPORTS, "briefing")}
    <label class="f">Describe the report you want (optional for the presets)</label>
    <textarea id="prompt" rows="3" placeholder="e.g. “A one-page memo for my manager comparing the three proposals”"></textarea>`;
  else if (kind === "flashcards" || kind === "quiz") inner = `
    <label class="f">Number of ${kind === "quiz" ? "questions" : "cards"}</label>${seg("count", [["fewer", "Fewer"], ["standard", "Standard"], ["more", "More"]], "standard")}
    <label class="f">Difficulty</label>${seg("difficulty", [["easy", "Easy"], ["medium", "Medium"], ["hard", "Hard"]], "medium")}
    <label class="f">What should the topic be?</label>
    <textarea id="prompt" rows="2" placeholder="e.g. “only chapter 3”, “key dates and people”"></textarea>`;
  else if (kind === "slides") inner = `
    <label class="f">Length</label>${seg("length", [["short", "Short"], ["default", "Default"], ["long", "Long"]], "default")}
    <label class="f">Describe the deck you want</label>
    <textarea id="prompt" rows="3" placeholder="e.g. “a pitch to investors”, “a lecture for first-year students”"></textarea>`;
  else inner = `<label class="f">Instructions (optional)</label>
    <textarea id="prompt" rows="3" placeholder="${kind === "mindmap" ? "e.g. “organise by time period”" : kind === "table" ? "e.g. “compare every product by price, launch date and rating”" : "e.g. “for a general audience, highlight the numbers”"}"></textarea>`;
  modal(`<h3>${t.icon} Customize ${t.label}</h3>${inner}${kind === "report" ? "" : sourcesPick}
    <div class="foot"><button class="pill" id="cancelC">Cancel</button><button class="pill primary" id="goC">Generate</button></div>`);
  const m = $("#modal");
  $$("[data-group]", m).forEach(g => $$("[data-v]", g).forEach(b => b.onclick = () => { $$("[data-v]", g).forEach(x => x.classList.remove("on")); b.classList.add("on"); }));
  bindVoicePreviews(m);
  $("#cancelC").onclick = closeModal;
  $("#goC").onclick = () => {
    const val = g => $(`[data-group="${g}"] .on`, m)?.dataset.v;
    const o = { prompt: $("#prompt")?.value || "" };
    for (const g of ["format", "length", "style", "difficulty"]) if (val(g)) o[g] = val(g);
    if (val("count")) o.count = { fewer: kind === "quiz" ? 5 : 8, standard: kind === "quiz" ? 10 : 15, more: kind === "quiz" ? 18 : 28 }[val("count")];
    if ($("#vA")) { o.voice_a = $("#vA").value; o.voice_b = $("#vB").value; }
    if ($("#vN")) o.narrator = $("#vN").value;
    if (kind === "report" && o.style === "custom" && !o.prompt.trim()) { toast("Describe the report you want", true); return; }
    closeModal();
    startStudio(kind, o);
  };
}

// output view
function renderOutputView() {
  const o = S.nb.outputs.find(x => x.id === S.studio.output);
  if (!o) { S.studio = null; return renderStudio(); }
  const t = tileOf(o.kind);
  $("#studioHeading").textContent = `Studio › ${t.label}`;
  setStudioWidth("wide");
  const body = $("#studioBody");
  body.innerHTML = `
    <div class="view-head"><button class="icon-btn" id="backStudio" title="Back to Studio">←</button>
      <span class="t" id="vTitle"></span>
      <button class="icon-btn" id="renameOut" title="Rename">✎</button>
      <button class="icon-btn" id="delOut" title="Delete">🗑</button></div>
    <div class="status-line" id="vStatus" hidden></div>
    <div id="vBody" style="height:${o.kind === "mindmap" ? "calc(100% - 50px)" : "auto"}"></div>`;
  $("#backStudio").onclick = () => { S.studio = null; renderStudio(); };
  $("#delOut").onclick = async () => {
    if (!confirm(`Delete “${dataOf(o).title}”?`)) return;
    if (o.status === "generating" && o.job) api(`/api/jobs/${o.job}/cancel`, { method: "POST" });
    await api(`/api/nb/${S.nb.id}/outputs/${o.id}`, { method: "DELETE" });
    S.nb.outputs = S.nb.outputs.filter(x => x.id !== o.id); S.studio = null; renderStudio();
  };
  $("#renameOut").onclick = async () => {
    const t2 = prompt("Rename", dataOf(o).title); if (!t2) return;
    await api(`/api/nb/${S.nb.id}/outputs/${o.id}`, { method: "PATCH", body: { title: t2 } });
    o.title = t2; if (LIVE[o.id]) LIVE[o.id].title = t2; VIEW.update();
  };
  const factory = VIEWERS[o.kind] || VIEWERS.report;
  VIEW?.destroy?.();
  VIEW = factory(o, $("#vBody"));
  VIEW.o = o;
  const baseUpdate = VIEW.update;
  VIEW.update = () => {
    const d = dataOf(VIEW.o);
    $("#vTitle").textContent = d.title;
    const s = $("#vStatus");
    if (d.status === "generating") { s.hidden = false; s.innerHTML = `<span class="spinner"></span><span>${esc(d.msg || "Generating")} — live preview</span><span style="flex:1"></span><button class="pill" id="stopGen" style="padding:3px 10px;font-size:12px">Stop</button>`; $("#stopGen").onclick = () => api(`/api/jobs/${VIEW.o.job}/cancel`, { method: "POST" }); }
    else if (d.status === "error") { s.hidden = false; s.innerHTML = `<span style="color:var(--bad)">⚠ ${esc(d.error)}</span>`; }
    else s.hidden = true;
    baseUpdate(d);
  };
  VIEW.update();
}

function actionsHTML(list) { return `<div class="view-actions">${list.map(([id, l]) => `<button class="pill" data-va="${id}">${l}</button>`).join("")}</div>`; }
function download(name, text, type = "text/plain") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
}
const fileName = (d, ext) => `${(d.title || "quire").replace(/[^\w\- ]+/g, "").trim() || "quire"}.${ext}`;

// ---------------------------------------------------------------- viewers
const VIEWERS = {};

VIEWERS.report = (o, el) => ({
  update(d) {
    const live = d.status === "generating";
    el.innerHTML = `<div class="md ${live ? "caret" : ""}" style="font-size:14.5px;line-height:1.7">${md(stripTitle(d.text)) || `<span class="shimmer">Writing…</span>`}</div>
      ${live ? "" : actionsHTML([["note", "📌 Save to note"], ["copy", "⧉ Copy"], ["dl", "⬇ Markdown"], ["speak", "🔊 Read aloud"]])}`;
    bindActions(el, d, { dl: () => download(fileName(d, "md"), stripTitle(d.text)) });
  },
});

function bindActions(el, d, extra = {}) {
  $$("[data-va]", el).forEach(b => b.onclick = () => {
    const a = b.dataset.va;
    if (extra[a]) return extra[a](b);
    if (a === "note") saveNote(d.title, stripTitle(d.text));
    if (a === "copy") { navigator.clipboard.writeText(stripTitle(d.text)); toast("Copied"); }
    if (a === "speak") speakText(stripTitle(d.text), b);
  });
}

// ---- table
VIEWERS.table = (o, el) => ({
  update(d) {
    const t = stripTitle(d.text);
    const note = (t.match(/^NOTE:\s*(.*)$/m) || [])[1];
    const table = t.split("\n").filter(l => /^\s*\|/.test(l)).join("\n");
    el.innerHTML = `<div class="md" style="overflow:auto">${md(table) || `<span class="shimmer">Building the table…</span>`}</div>
      ${note ? `<p style="color:var(--muted)">${esc(note)}</p>` : ""}
      ${d.status === "generating" ? "" : actionsHTML([["csv", "⬇ CSV"], ["copy", "⧉ Copy"], ["note", "📌 Save to note"]])}`;
    bindActions(el, d, {
      csv: () => {
        const rows = table.split("\n").filter(r => !/^\s*\|?\s*:?-{2,}/.test(r)).map(r => r.trim().replace(/^\||\|$/g, "").split("|").map(c => `"${c.trim().replace(/\*\*/g, "").replace(/"/g, '""')}"`).join(","));
        download(fileName(d, "csv"), rows.join("\n"), "text/csv");
      },
    });
  },
});

// ---- flashcards
function parseCards(text) {
  const cards = [];
  let cur = null;
  for (const l of text.split("\n")) {
    const q = l.match(/^\s*\**Q\**\s*[:.]\s*(.*)/i), a = l.match(/^\s*\**A\**\s*[:.]\s*(.*)/i);
    if (q) { cur = { q: q[1], a: "" }; cards.push(cur); }
    else if (a && cur) cur.a = a[1];
    else if (cur && l.trim() && cur.a) cur.a += " " + l.trim();
  }
  return cards;
}
VIEWERS.flashcards = (o, el) => {
  const st = { i: 0, flip: false, got: new Set(), missed: new Set(), only: null };
  const v = {
    update(d) {
      const all = parseCards(d.text);
      const live = d.status === "generating";
      const deck = st.only ? st.only.map(i => all[i]).filter(Boolean) : all;
      if (!deck.length) { el.innerHTML = `<div class="empty"><span class="shimmer">Making cards…</span></div>`; return; }
      st.i = Math.min(st.i, deck.length - 1);
      const c = deck[st.i], gi = st.only ? st.only[st.i] : st.i;
      el.innerHTML = `
        <div class="fc-stage"><div class="fc ${st.flip ? "flipped" : ""}" id="card">
          <div class="face front">${esc(c.q)}<div class="hint">Click the card to see the answer</div></div>
          <div class="face back">${esc(c.a || "…")}<div class="hint">Click to flip back</div></div></div></div>
        <div class="fc-nav">
          <button class="pill" id="prev">←</button>
          <span class="fc-count">${st.i + 1} / ${deck.length}${live ? "+" : ""}</span>
          <button class="pill" id="next">→</button></div>
        <div class="fc-nav" style="margin-top:12px">
          <button class="pill bad" id="miss">✗ Missed it ${st.missed.size ? `(${st.missed.size})` : ""}</button>
          <button class="pill good" id="got">✓ Got it ${st.got.size ? `(${st.got.size})` : ""}</button></div>
        <div class="fc-nav" style="margin-top:12px">
          ${st.missed.size && !st.only ? `<button class="pill" id="review">Review ${st.missed.size} missed</button>` : ""}
          ${st.only ? `<button class="pill" id="allCards">Show all cards</button>` : ""}
          ${live ? "" : `<button class="pill" id="dlCards">⬇ Export (CSV)</button>`}</div>
        <p style="color:var(--muted);text-align:center;font-size:12px">Keys: Space flips, ← → move.</p>`;
      $("#card").onclick = () => { st.flip = !st.flip; $("#card").classList.toggle("flipped", st.flip); };
      const move = n => { st.i = Math.max(0, Math.min(deck.length - 1, st.i + n)); st.flip = false; v.update(dataOf(o)); };
      $("#prev").onclick = () => move(-1); $("#next").onclick = () => move(1);
      $("#got").onclick = () => { st.got.add(gi); st.missed.delete(gi); move(1); };
      $("#miss").onclick = () => { st.missed.add(gi); st.got.delete(gi); move(1); };
      $("#review") && ($("#review").onclick = () => { st.only = [...st.missed].sort((a, b) => a - b); st.i = 0; st.flip = false; v.update(dataOf(o)); });
      $("#allCards") && ($("#allCards").onclick = () => { st.only = null; st.i = 0; v.update(dataOf(o)); });
      $("#dlCards") && ($("#dlCards").onclick = () => download(fileName(d, "csv"), all.map(c => `"${c.q.replace(/"/g, '""')}","${c.a.replace(/"/g, '""')}"`).join("\n"), "text/csv"));
      v.keys = e => {
        if (e.target.closest("input,textarea")) return;
        if (e.key === " ") { e.preventDefault(); $("#card")?.click(); }
        if (e.key === "ArrowRight") move(1);
        if (e.key === "ArrowLeft") move(-1);
      };
    },
    destroy() { document.removeEventListener("keydown", keyRelay); },
  };
  const keyRelay = e => v.keys?.(e);
  document.addEventListener("keydown", keyRelay);
  return v;
};

// ---- quiz
function parseQuiz(text) {
  const qs = [];
  let cur = null;
  for (const l of text.split("\n")) {
    let m;
    if ((m = l.match(/^\s*\**Q\d*\**\s*[:.]\s*(.*)/i))) { cur = { q: m[1], opts: [], ans: null, why: "" }; qs.push(cur); }
    else if (cur && (m = l.match(/^\s*\(?([A-D])[).:]\s+(.*)/))) cur.opts.push({ k: m[1], t: m[2] });
    else if (cur && (m = l.match(/^\s*\**ANSWER\**\s*:\s*\(?([A-D])/i))) cur.ans = m[1].toUpperCase();
    else if (cur && (m = l.match(/^\s*\**WHY\**\s*:\s*(.*)/i))) cur.why = m[1];
  }
  return qs;
}
VIEWERS.quiz = (o, el) => {
  const picked = {};
  const v = {
    update(d) {
      const qs = parseQuiz(d.text);
      const answered = Object.keys(picked).length;
      const right = Object.entries(picked).filter(([i, k]) => qs[i]?.ans === k).length;
      el.innerHTML = (answered ? `<div class="score">Score: ${right} / ${answered}${answered === qs.length && d.status !== "generating" ? ` — ${Math.round(100 * right / qs.length)}%` : ""}</div>` : "") +
        (qs.length ? qs.map((q, i) => {
          const p = picked[i];
          return `<div class="q"><div class="qt">${i + 1}. ${esc(q.q)}</div>
            ${q.opts.map(op => `<button class="opt ${p ? (op.k === q.ans ? "right" : op.k === p ? "wrong" : "") : ""}" data-q="${i}" data-k="${op.k}" ${p || !q.ans ? "disabled" : ""}>${op.k}. ${esc(op.t)}</button>`).join("")}
            ${p ? `<div class="why">${p === q.ans ? "✓ Correct." : `✗ The answer is ${q.ans}.`} ${esc(q.why)}</div>` : ""}</div>`;
        }).join("") : `<div class="empty"><span class="shimmer">Writing questions…</span></div>`) +
        (d.status === "generating" ? "" : actionsHTML([["reset", "↺ Retake"], ["explain", "💬 Discuss my results in chat"]]));
      $$(".opt", el).forEach(b => b.onclick = () => { picked[b.dataset.q] = b.dataset.k; v.update(dataOf(o)); });
      bindActions(el, d, {
        reset: () => { for (const k in picked) delete picked[k]; v.update(dataOf(o)); },
        explain: () => {
          const missed = qs.filter((q, i) => picked[i] && picked[i] !== q.ans).map(q => `“${q.q}”`);
          ask(missed.length ? `I got these quiz questions wrong: ${missed.join("; ")}. Explain the right answers and the ideas behind them.` : `I took the quiz “${d.title}”. What should I study next to go deeper?`);
        },
      });
    },
  };
  return v;
};

// ---- slides (also used by video)
function parseSlides(text) {
  const slides = [];
  let cur = null;
  const title = (text.match(/^\s*TITLE:\s*(.*)$/m) || [])[1] || "";
  for (const l of text.split("\n")) {
    let m;
    // content before the first heading belongs to an implicit title slide (the server counts it the same way)
    if (!cur && !/^\s*(TITLE:|#)/.test(l) && /^\s*([-*•]\s|NOTES?:|NARRATION:)/i.test(l)) { cur = { h: title, b: [], notes: "", narr: "" }; slides.push(cur); }
    if ((m = l.match(/^\s*#{1,6}\s+(.*)/))) { cur = { h: m[1].replace(/\*\*/g, ""), b: [], notes: "", narr: "" }; slides.push(cur); }
    else if (cur && (m = l.match(/^\s*[-*•]\s+(.*)/))) cur.b.push(m[1]);
    else if (cur && (m = l.match(/^\s*NOTES?:\s*(.*)/i))) cur.notes = m[1];
    else if (cur && (m = l.match(/^\s*NARRATION:\s*(.*)/i))) cur.narr = m[1];
  }
  return slides;
}
function slideHTML(s, i, n, caption) {
  if (!s) return `<div class="slide"><span class="shimmer">Designing slides…</span></div>`;
  return `<div class="slide ${i === 0 ? "title-slide" : ""}">
    <h2>${inline(s.h)}</h2>${s.b.length ? `<ul>${s.b.map(b => `<li>${inline(b)}</li>`).join("")}</ul>` : ""}
    <span class="num">${i + 1} / ${n}</span>${caption ? `<div class="caption">${esc(caption)}</div>` : ""}</div>`;
}
VIEWERS.slides = (o, el) => {
  const st = { i: 0 };
  const v = {
    update(d) {
      const slides = parseSlides(d.text);
      const live = d.status === "generating";
      if (live && st.follow !== false) st.i = Math.max(0, slides.length - 1);
      st.i = Math.min(st.i, Math.max(0, slides.length - 1));
      const s = slides[st.i];
      el.innerHTML = `<div class="deck">
        <div id="stage">${slideHTML(s, st.i, slides.length)}</div>
        <div class="slide-nav"><button class="pill" id="sp">←</button><span class="fc-count">${slides.length ? st.i + 1 : 0} / ${slides.length}${live ? "+" : ""}</span><button class="pill" id="sn">→</button>
          <button class="pill" id="sfs" title="Present full screen">⛶ Present</button></div>
        ${s?.notes ? `<div class="notes"><b>Speaker notes:</b> ${esc(s.notes)}</div>` : ""}
        <div class="thumbs">${slides.map((x, i) => `<button class="th ${i === st.i ? "on" : ""}" data-i="${i}"><b>${esc(x.h)}</b></button>`).join("")}</div>
        ${live ? "" : actionsHTML([["md", "⬇ Markdown outline"], ["print", "🖨 Print / PDF"], ["note", "📌 Save to note"]])}</div>`;
      const go = i => { st.i = Math.max(0, Math.min(slides.length - 1, i)); st.follow = false; v.update(dataOf(o)); };
      $("#sp").onclick = () => go(st.i - 1); $("#sn").onclick = () => go(st.i + 1);
      $$(".th", el).forEach(b => b.onclick = () => go(+b.dataset.i));
      $("#sfs").onclick = () => $("#stage .slide")?.requestFullscreen?.();
      bindActions(el, d, {
        md: () => download(fileName(d, "md"), stripTitle(d.text)),
        print: () => {
          const w = window.open("", "_blank");
          w.document.write(`<html><head><title>${esc(d.title)}</title><link rel="stylesheet" href="/app.css"><style>body{overflow:visible;display:block;background:#fff}.slide{margin:0 0 12px;break-after:page;border-radius:0}@page{size:landscape;margin:0}</style></head><body>${slides.map((x, i) => slideHTML(x, i, slides.length)).join("")}<script>onload=()=>print()<\/script></body></html>`);
          w.document.close();
        },
      });
      v.keys = e => { if (e.target.closest("input,textarea")) return; if (e.key === "ArrowRight") go(st.i + 1); if (e.key === "ArrowLeft") go(st.i - 1); };
    },
    destroy() { document.removeEventListener("keydown", relay); },
  };
  const relay = e => v.keys?.(e);
  document.addEventListener("keydown", relay);
  return v;
};

// ---- infographic
VIEWERS.infographic = (o, el) => ({
  update(d) {
    const get = k => [...d.text.matchAll(new RegExp(`^\\s*${k}:\\s*(.*)$`, "gim"))].map(m => m[1].trim());
    const [title] = get("TITLE"), [sub] = get("SUBTITLE"), [quote] = get("QUOTE"), [take] = get("TAKEAWAY");
    // tolerate several items packed on one line, and "—" instead of "|"
    const splitVL = s => {
      const m = s.match(/^(.{1,28}?)\s+[—–:-]\s+(.+)$/) || s.match(/^([~≈<>]?\s*[\d.,]+\s*(?:%|\+|x|×)?\s*(?:billion|million|thousand|years?|mm|°C|km|species|days|hours)?)\s+(.+)$/i);
      return m ? [m[1].trim(), m[2].trim()] : [s, ""];
    };
    const stats = get("STAT").flatMap(s => {
      const parts = s.split("|").map(x => x.trim()).filter(Boolean);
      if (parts.length === 2 && parts[0].length <= 24) return [parts];
      return parts.map(splitVL);
    }).slice(0, 6);
    const emojiRe = /^(\p{Extended_Pictographic}\uFE0F?)\s*/u;
    const points = get("POINT").flatMap(s => {
      const parts = s.split("|").map(x => x.trim()).filter(Boolean);
      if (parts.length === 3 && !/\w/.test(parts[0])) return [parts];
      return parts.map(p => {
        const e = (p.match(emojiRe) || [])[1] || "•";
        const rest = p.replace(emojiRe, "");
        const [h, t] = rest.includes(":") && rest.indexOf(":") < 40 ? [rest.slice(0, rest.indexOf(":")), rest.slice(rest.indexOf(":") + 1).trim()] : ["", rest];
        return [e, h, t];
      });
    }).slice(0, 8);
    const steps = get("STEP");
    el.innerHTML = `<div class="info">
      <div class="hero"><h1>${esc(title || "…")}</h1><p>${esc(sub || "")}</p></div>
      ${stats.length ? `<div class="stats">${stats.map(([v, l]) => `<div class="stat node-new"><b>${esc(v)}</b><span>${esc(l || "")}</span></div>`).join("")}</div>` : ""}
      ${points.length ? `<div class="points">${points.map(([e, h, t]) => `<div class="point node-new"><span class="e">${esc(e)}</span><div><b>${esc(h || "")}</b>${esc(t || "")}</div></div>`).join("")}</div>` : ""}
      ${steps.length ? `<div class="steps">${steps.map((s, i) => `<div class="step" data-n="${i + 1}">${esc(s)}</div>`).join("")}</div>` : ""}
      ${quote ? `<div class="quote">“${esc(quote.replace(/^["“]|["”]$/g, ""))}”</div>` : ""}
      ${take ? `<div class="take">→ ${esc(take)}</div>` : ""}
    </div>${d.status === "generating" ? "" : actionsHTML([["print", "🖨 Print / PDF"]])}`;
    bindActions(el, d, { print: () => { const w = window.open("", "_blank"); w.document.write(`<html><head><link rel="stylesheet" href="/app.css"><style>body{overflow:visible;display:block;padding:20px}</style></head><body>${$(".info", el).outerHTML}<script>onload=()=>print()<\/script></body></html>`); w.document.close(); } });
  },
});

// ---- mind map
function parseMind(text, fallback) {
  const title = (text.match(/^\s*TITLE:\s*(.*)$/m) || [])[1]?.trim() || fallback;
  const root = { name: title, kids: [], depth: 0, key: "r" };
  const stack = [{ ind: -1, node: root }];
  for (const l of text.split("\n")) {
    const m = l.match(/^(\s*)[-*•]\s+(.*)$/);
    if (!m || !m[2].trim()) continue;
    const ind = m[1].replace(/\t/g, "  ").length;
    while (stack.length > 1 && ind <= stack.at(-1).ind) stack.pop();
    const parent = stack.at(-1).node;
    const node = { name: m[2].replace(/\*\*/g, "").trim(), kids: [], depth: parent.depth + 1, key: `${parent.key}.${parent.kids.length}`, parent };
    parent.kids.push(node);
    stack.push({ ind, node });
  }
  return root;
}
const measure = (() => { const c = document.createElement("canvas").getContext("2d"); return t => { c.font = "13px " + getComputedStyle(document.body).fontFamily; return c.measureText(t).width; }; })();

VIEWERS.mindmap = (o, el) => {
  const st = { collapsed: null, tx: 40, ty: 0, k: 1, seen: new Set(), fitted: false };
  let root = null;
  el.innerHTML = `<div class="mm-view" id="mm"><svg><g id="mmG"></g></svg>
    <div class="mm-tools"><button id="mmIn" title="Zoom in">＋</button><button id="mmOut" title="Zoom out">－</button><button id="mmFit" title="Fit">⤢</button>
    <button id="mmExp" title="Expand all">⊞</button><button id="mmCol" title="Collapse all">⊟</button><button id="mmDl" title="Download SVG">⬇</button></div></div>
    <p style="color:var(--muted);font-size:12px;margin:8px 2px 0">Click a node to ask the chat about it · click ‹ › to fold branches · drag to pan, scroll to zoom.</p>`;
  const box = $("#mm", el), svg = $("svg", box), g = $("#mmG", box);
  const apply = () => g.setAttribute("transform", `translate(${st.tx},${st.ty}) scale(${st.k})`);
  const colors = ["var(--accent-soft)", "var(--t-mind)", "var(--t-audio)", "var(--t-video)", "var(--t-report)"];
  function draw() {
    if (!root) return;
    let y = 0;
    const nodes = [], links = [];
    const lay = (n, x) => {
      n.w = Math.min(260, measure(n.name.length > 42 ? n.name.slice(0, 40) + "…" : n.name) + 28);
      n.x = x;
      const open = n.kids.length && !st.collapsed.has(n.key);
      if (open) {
        for (const k of n.kids) { lay(k, x + n.w + 56); links.push([n, k]); }
        n.y = (n.kids[0].y + n.kids.at(-1).y) / 2;
      } else { n.y = y; y += 42; }
      nodes.push(n);
    };
    lay(root, 0);
    g.innerHTML =
      links.map(([a, b]) => { const x1 = a.x + a.w + (a.kids.length ? 14 : 0), x2 = b.x, mx = (x1 + x2) / 2; return `<path class="link" d="M${x1},${a.y} C${mx},${a.y} ${mx},${b.y} ${x2},${b.y}"/>`; }).join("") +
      nodes.map(n => {
        const isNew = !st.seen.has(n.key); st.seen.add(n.key);
        const label = n.name.length > 42 ? n.name.slice(0, 40) + "…" : n.name;
        const fold = n.kids.length ? `<g class="toggle" data-t="${n.key}"><circle cx="${n.x + n.w + 12}" cy="${n.y}" r="9"/><text x="${n.x + n.w + 12}" y="${n.y + 1}">${st.collapsed.has(n.key) ? "›" : "‹"}</text></g>` : "";
        return `<g class="node ${isNew ? "node-new" : ""}" data-k="${n.key}" style="transform-origin:${n.x}px ${n.y}px"><title>${esc(n.name)}</title>
          <rect x="${n.x}" y="${n.y - 15}" width="${n.w}" height="30" fill="${colors[Math.min(n.depth, 4)]}" stroke="${n.depth === 0 ? "var(--accent)" : "var(--line)"}"/>
          <text x="${n.x + 14}" y="${n.y + 1}" ${n.depth === 0 ? 'font-weight="600"' : ""}>${esc(label)}</text></g>${fold}`;
      }).join("");
    if (!st.fitted) fit(false);
    const byKey = new Map(nodes.map(n => [n.key, n]));
    $$(".toggle", g).forEach(t => t.onclick = e => { e.stopPropagation(); const k = t.dataset.t; st.collapsed.has(k) ? st.collapsed.delete(k) : st.collapsed.add(k); draw(); });
    $$(".node", g).forEach(t => t.onclick = () => {
      if (st.dragged) return;
      const n = byKey.get(t.dataset.k);
      const path = []; for (let p = n.parent; p; p = p.parent) path.unshift(p.name);
      ask(path.length ? `Discuss what these sources say about ${n.name}, in the larger context of ${path.join(" › ")}.` : `Give me an overview of ${n.name} based on the sources.`);
    });
  }
  function fit(animate = true) {
    const b = g.getBBox(); if (!b.width) return;
    const W = box.clientWidth, H = box.clientHeight;
    st.k = Math.min(1.6, Math.max(0.3, Math.min((W - 60) / b.width, (H - 40) / b.height)));
    st.tx = 30 - b.x * st.k; st.ty = H / 2 - (b.y + b.height / 2) * st.k;
    g.style.transition = animate ? "transform .3s" : ""; apply(); setTimeout(() => g.style.transition = "", 320);
  }
  // pan & zoom
  let drag = null;
  svg.onpointerdown = e => { drag = { x: e.clientX, y: e.clientY, tx: st.tx, ty: st.ty }; st.dragged = false; };
  window.addEventListener("pointermove", e => { if (!drag) return; const dx = e.clientX - drag.x, dy = e.clientY - drag.y; if (Math.abs(dx) + Math.abs(dy) > 4) st.dragged = true; st.tx = drag.tx + dx; st.ty = drag.ty + dy; apply(); });
  window.addEventListener("pointerup", () => { drag = null; setTimeout(() => st.dragged = false, 0); });
  svg.addEventListener("wheel", e => {
    e.preventDefault();
    const r = svg.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
    const k2 = Math.min(3, Math.max(0.2, st.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    st.tx = mx - (mx - st.tx) * k2 / st.k; st.ty = my - (my - st.ty) * k2 / st.k; st.k = k2; apply();
  }, { passive: false });
  const zoom = f => { st.k = Math.min(3, Math.max(0.2, st.k * f)); apply(); };
  $("#mmIn", el).onclick = () => zoom(1.2); $("#mmOut", el).onclick = () => zoom(1 / 1.2); $("#mmFit", el).onclick = () => fit();
  $("#mmExp", el).onclick = () => { st.collapsed.clear(); draw(); fit(); };
  $("#mmCol", el).onclick = () => { const all = []; const w = n => { if (n.depth >= 1 && n.kids.length) all.push(n.key); n.kids.forEach(w); }; w(root); st.collapsed = new Set(all); draw(); fit(); };
  $("#mmDl", el).onclick = () => {
    const clone = svg.cloneNode(true);
    const css = `text{font:13px sans-serif;dominant-baseline:middle}.link{fill:none;stroke:#999}rect{rx:10px}circle{fill:#fff;stroke:#999}`;
    const b = g.getBBox();
    clone.setAttribute("viewBox", `${b.x - 20} ${b.y - 20} ${b.width + 40} ${b.height + 40}`);
    clone.querySelector("g").removeAttribute("transform");
    clone.insertAdjacentHTML("afterbegin", `<style>${css}</style>`);
    let s = new XMLSerializer().serializeToString(clone);
    const cs = getComputedStyle(document.documentElement);
    s = s.replace(/var\((--[\w-]+)\)/g, (_, v) => cs.getPropertyValue(v).trim() || "#ddd");
    download(fileName(dataOf(o), "svg"), s, "image/svg+xml");
  };
  return {
    update(d) {
      root = parseMind(d.text, "Mind map");
      if (!st.collapsed) {
        // opening a finished map: show the main branches and their sub-topics; while live, show everything growing
        st.collapsed = new Set();
        if (d.status !== "generating") { const w = n => { if (n.depth >= 1 && n.kids.length) st.collapsed.add(n.key); n.kids.forEach(w); }; w(root); }
      }
      draw();
      if (d.status === "generating") fit(false);
      else if (!st.fitted) { st.fitted = true; fit(false); }
    },
  };
};

// ---- audio overview: plays each line as soon as it's voiced
function scriptLines(text, names = {}) {
  const out = [];
  for (const l of text.split("\n")) {
    const t = l.trim();
    let who = null, said = "";
    for (const [k, prefix] of [["A", "A:"], ["B", "B:"], ["A", names.A + ":"], ["B", names.B + ":"]]) {
      if (t.startsWith(prefix)) { who = k; said = t.slice(prefix.length); break; }
    }
    said = said.trim().replace(/^\*\*/, "").trim();
    if (who && said) out.push({ speaker: who, text: said });
  }
  return out;
}

VIEWERS.audio = (o, el) => {
  const nbId = S.nb.id;
  const audio = new Audio();
  const st = { idx: 0, playing: false, waiting: false, rate: 1, joinQ: [], joins: [], joinBusy: false, cur: null };
  const names = { A: voiceName(o.options?.voice_a || S.settings?.settings?.host_a || "chatterbox:emma_lively"), B: voiceName(o.options?.voice_b || S.settings?.settings?.host_b || "chatterbox:marcus_warm") };
  if (names.A === names.B) names.B = "Sam";
  if (o.options?.format === "brief") names.B = names.A;
  const segs = () => dataOf(o).segments;
  el.innerHTML = `
    <div class="player">
      <div class="row">
        <button class="play-btn" id="pp" title="Play / pause">▶</button>
        <div class="wave" id="wave"></div>
        <span class="time" id="tm">0:00</span>
      </div>
      <div class="now-speaking" id="now"></div>
      <div class="sub">
        <select id="rate" title="Speed">${[0.75, 1, 1.25, 1.5, 2].map(r => `<option value="${r}" ${r === 1 ? "selected" : ""}>${r}×</option>`).join("")}</select>
        <button class="pill" id="back10" style="padding:4px 12px">↺ Replay line</button>
        <button class="pill" id="fwd" style="padding:4px 12px">Skip ↷</button>
        <span style="flex:1"></span>
        <a class="pill" id="dl" style="padding:4px 12px;text-decoration:none" download>⬇ WAV</a>
      </div>
      <div class="join-box" id="joinBox">
        <input id="joinQ" placeholder="✋ Join the conversation — ask the hosts a question…">
        <button class="pill primary" id="joinGo">Ask</button>
      </div>
    </div>
    <div class="transcript" id="tr"></div>`;
  const pp = $("#pp", el), wave = $("#wave", el), tm = $("#tm", el), now = $("#now", el), tr = $("#tr", el);
  const url = f => `/media/${nbId}/${o.id}/${f}`;

  function play(seg) {
    st.cur = seg;
    audio.src = url(seg.file);
    audio.playbackRate = st.rate;
    audio.play().catch(() => {});
    st.playing = true; st.waiting = false;
    paint();
  }
  function next() {
    if (st.joinQ.length) return play(st.joinQ.shift());
    if (st.joinBusy) { st.waiting = true; return paint(); }
    if (st.cur?.join) { st.cur = null; } else st.idx++;
    const s = segs();
    if (st.idx < s.length) play(s[st.idx]);
    else if (dataOf(o).status === "generating") { st.waiting = true; paint(); }
    else { st.playing = false; st.idx = 0; st.cur = null; paint(); }
  }
  audio.onended = next;
  let lastPaint = 0;
  audio.ontimeupdate = () => { paintTime(); if (Date.now() - lastPaint > 900) { lastPaint = Date.now(); paintWave(); } };
  pp.onclick = () => {
    if (st.playing && !st.waiting) { audio.pause(); st.playing = false; paint(); return; }
    if (st.cur && audio.src && audio.paused && audio.currentTime > 0 && !audio.ended) { audio.play(); st.playing = true; paint(); return; }
    const s = segs();
    if (st.idx < s.length) play(s[st.idx]);
    else { st.playing = true; st.waiting = true; paint(); }
  };
  $("#rate", el).onchange = e => { st.rate = +e.target.value; audio.playbackRate = st.rate; };
  $("#back10", el).onclick = () => { const s = segs(); if (s[st.idx]) play(s[st.idx]); };
  $("#fwd", el).onclick = () => { audio.pause(); next(); };
  const seekTo = i => { st.joinQ = []; const s = segs(); if (i < s.length) { st.idx = i; play(s[i]); } };

  // call-in
  $("#joinQ", el).addEventListener("keydown", e => { if (e.key === "Enter") $("#joinGo", el).click(); });
  $("#joinGo", el).onclick = async () => {
    const q = $("#joinQ", el).value.trim();
    if (!q || st.joinBusy) return;
    $("#joinQ", el).value = "";
    audio.pause();
    st.joinBusy = true; st.playing = true; st.waiting = true;
    const entry = { after: st.idx, q, segs: [] };
    st.joins.push(entry);
    paint();
    try {
      const r = await api(`/api/nb/${nbId}/outputs/${o.id}/join`, { method: "POST", body: { question: q, at: st.idx } });
      await followJob(r.job, ev => {
        if (ev.t === "segment") {
          const seg = { ...ev.segment, join: true };
          entry.segs.push(seg);
          if (st.waiting && !st.cur?.join || (st.waiting && audio.ended)) play(seg); else st.joinQ.push(seg);
          paint();
        }
        if (ev.t === "error") toast(`Join: ${ev.msg}`, true);
      });
    } catch (e) { toast(e.message, true); }
    st.joinBusy = false;
    // resume the episode from the line that was interrupted
    if (st.waiting && !st.joinQ.length) { st.cur = null; const s = segs(); if (s[st.idx]) play(s[st.idx]); }
    paint();
  };

  function totalSecs() {
    const d = dataOf(o), s = d.segments;
    const done = s.reduce((a, x) => a + x.seconds, 0);
    const pending = scriptLines(d.text, names).slice(s.length).reduce((a, l) => a + l.text.split(/\s+/).length * 0.4, 0);
    return { done, est: done + pending };
  }
  function paintTime() {
    const s = segs();
    let t = 0;
    for (let i = 0; i < Math.min(st.idx, s.length); i++) t += s[i].seconds;
    if (st.cur && !st.cur.join) t += audio.currentTime || 0;
    const { done, est } = totalSecs();
    tm.textContent = `${fmtTime(t)} / ${fmtTime(dataOf(o).status === "generating" ? est : done)}`;
  }
  function paintWave() {
    const d = dataOf(o);
    const s = d.segments, lines = scriptLines(d.text, names);
    // waveform: bars spread by duration (estimated for lines not voiced yet); played part lit
    const all = lines.length >= s.length ? lines : s;
    const total = all.reduce((a, l, i) => a + (s[i] ? s[i].seconds : l.text.split(/\s+/).length * 0.4), 0) || 1;
    const per = Math.max(0.4, total / 90); // about 90 bars across the whole episode
    let played = 0;
    if (st.cur && !st.cur.join) { for (let i = 0; i < st.idx; i++) played += s[i]?.seconds || 0; played += audio.currentTime || 0; }
    else for (let i = 0; i < st.idx; i++) played += s[i]?.seconds || 0;
    let html = "", t0 = 0;
    all.forEach((l, i) => {
      const seg = s[i];
      const w = seg ? seg.seconds : l.text.split(/\s+/).length * 0.4;
      const n = Math.max(1, Math.round(w / per));
      for (let k = 0; k < n; k++) {
        const h = 22 + ((l.text.charCodeAt(k % l.text.length) * 7 + k * 31 + i * 17) % 76);
        const at = t0 + (k + 0.5) * w / n;
        html += `<i data-i="${i}" class="${!seg ? "pending" : at <= played ? "on" : ""}" style="height:${h}%"></i>`;
      }
      t0 += w;
    });
    wave.innerHTML = html;
    $$("i", wave).forEach(b => b.onclick = () => { const i = +b.dataset.i; if (s[i]) seekTo(i); });
  }
  function paint() {
    const d = dataOf(o);
    const s = d.segments, lines = scriptLines(d.text, names);
    pp.textContent = st.playing && !st.waiting ? "❚❚" : "▶";
    pp.disabled = !s.length && d.status !== "generating";
    paintWave();
    // now speaking
    const cur = st.cur;
    if (st.joinBusy && !cur?.join && st.waiting) now.innerHTML = `<div class="who">On air</div><span class="shimmer">The hosts are taking your question…</span>`;
    else if (cur) now.innerHTML = `<div class="who">${esc(names[cur.speaker] || "Host")}${cur.join ? " · answering you" : ""}</div>${esc(cur.text)}`;
    else if (st.waiting) now.innerHTML = `<span class="shimmer">${d.msg?.includes("voices") ? "Voicing the next line…" : "Waiting for the next line…"}</span>`;
    else if (!s.length) now.innerHTML = d.status === "generating" ? `<span class="shimmer">Writing the script — playback starts as soon as the first line is voiced.</span>` : "";
    else now.innerHTML = `<span style="color:var(--muted)">${s.length} lines · press play</span>`;
    const dl = $("#dl", el);
    dl.hidden = !(d.full && d.status === "ready");
    dl.href = url("full.wav"); dl.download = fileName(d, "wav");
    // transcript
    let html = "";
    lines.forEach((l, i) => {
      const seg = s[i];
      const active = st.cur && !st.cur.join && i === st.idx;
      html += `<div class="line ${seg ? "" : "pending"} ${active ? "active" : ""}" data-i="${i}"><span class="spk ${l.speaker}">${esc(names[l.speaker])}</span><span>${esc(l.text)}</span></div>`;
      for (const j of st.joins.filter(j => j.after === i)) {
        html += `<div class="line join"><span class="spk">You</span><span><b>${esc(j.q)}</b></span></div>`;
        html += j.segs.map(x => `<div class="line join ${st.cur === x ? "active" : ""}"><span class="spk ${x.speaker}">${esc(names[x.speaker])}</span><span>${esc(x.text)}</span></div>`).join("");
      }
    });
    if (d.status === "generating") html += `<div class="line pending"><span class="spk"></span><span class="caret"></span></div>`;
    tr.innerHTML = html;
    $$(".line[data-i]", tr).forEach(r => r.onclick = () => { const i = +r.dataset.i; if (s[i]) seekTo(i); });
    $(".line.active", tr)?.scrollIntoView({ block: "nearest" });
    paintTime();
  }
  return {
    update() {
      // a newly voiced line arrived while the player was waiting for it
      const s = segs();
      if (st.waiting && st.playing && !st.joinBusy && st.idx < s.length) play(s[st.idx]);
      else paint();
    },
    destroy() { audio.pause(); audio.src = ""; },
  };
};

// ---- video overview: narrated slideshow
VIEWERS.video = (o, el) => {
  const nbId = S.nb.id;
  const audio = new Audio();
  const st = { idx: 0, playing: false, waiting: false, view: 0 };
  el.innerHTML = `<div class="deck">
      <div id="vstage"></div>
      <div class="player" style="padding:12px 14px;margin:0"><div class="row">
        <button class="play-btn" id="vpp" style="width:44px;height:44px">▶</button>
        <div class="wave" id="vwave" style="height:30px"></div><span class="time" id="vtm"></span>
        <button class="pill" id="vfs" title="Full screen">⛶</button></div></div>
      <div class="thumbs" id="vthumbs"></div></div>`;
  const segs = () => dataOf(o).segments;
  const play = i => { const s = segs()[i]; if (!s) return; st.idx = i; st.view = s.slide - 1; audio.src = `/media/${nbId}/${o.id}/${s.file}`; audio.play().catch(() => {}); st.playing = true; st.waiting = false; paint(); };
  audio.onended = () => { const s = segs(); if (st.idx + 1 < s.length) play(st.idx + 1); else if (dataOf(o).status === "generating") { st.idx++; st.waiting = true; paint(); } else { st.playing = false; st.idx = 0; paint(); } };
  audio.ontimeupdate = () => paintTime();
  $("#vpp", el).onclick = () => {
    if (st.playing && !st.waiting) { audio.pause(); st.playing = false; return paint(); }
    if (audio.src && audio.paused && audio.currentTime > 0 && !audio.ended) { audio.play(); st.playing = true; return paint(); }
    if (st.idx < segs().length) play(st.idx); else { st.playing = st.waiting = true; paint(); }
  };
  $("#vfs", el).onclick = () => $("#vstage .slide", el)?.requestFullscreen?.();
  function paintTime() {
    const s = segs(); let t = 0;
    for (let i = 0; i < Math.min(st.idx, s.length); i++) t += s[i].seconds;
    t += audio.currentTime || 0;
    $("#vtm", el).textContent = `${fmtTime(t)} / ${fmtTime(s.reduce((a, x) => a + x.seconds, 0))}`;
  }
  function paint() {
    const d = dataOf(o), slides = parseSlides(d.text), s = d.segments;
    if (!st.playing && d.status === "generating" && slides.length) st.view = Math.max(0, Math.min(st.view, slides.length - 1));
    const cur = st.playing && s[st.idx] ? s[st.idx] : null;
    $("#vstage", el).innerHTML = slideHTML(slides[st.view], st.view, slides.length, cur?.text);
    $("#vpp", el).textContent = st.playing && !st.waiting ? "❚❚" : "▶";
    $("#vwave", el).innerHTML = slides.map((x, i) => {
      const done = s.some(g => g.slide === i + 1);
      return `<i data-i="${i}" class="${!done ? "pending" : i <= st.view && st.playing ? "on" : ""}" style="height:${40 + (i * 23) % 50}%"></i>`;
    }).join("");
    $$("#vwave i", el).forEach(b => b.onclick = () => { const k = s.findIndex(g => g.slide === +b.dataset.i + 1); if (k >= 0) play(k); else { st.view = +b.dataset.i; paint(); } });
    $("#vthumbs", el).innerHTML = slides.map((x, i) => `<button class="th ${i === st.view ? "on" : ""}" data-i="${i}"><b>${esc(x.h)}</b></button>`).join("");
    $$("#vthumbs .th", el).forEach(b => b.onclick = () => { const k = s.findIndex(g => g.slide === +b.dataset.i + 1); if (k >= 0) play(k); else { st.view = +b.dataset.i; paint(); } });
    if (!slides.length) $("#vstage", el).innerHTML = `<div class="slide"><span class="shimmer">Writing the storyboard…</span></div>`;
    paintTime();
  }
  return {
    update() { const s = segs(); if (st.waiting && st.playing && st.idx < s.length) play(st.idx); else paint(); },
    destroy() { audio.pause(); audio.src = ""; },
  };
};

// ---------------------------------------------------------------- note view
function renderNoteView() {
  const n = S.nb.notes.find(x => x.id === S.studio.note);
  if (!n) { S.studio = null; return renderStudio(); }
  setStudioWidth("wide");
  $("#studioHeading").textContent = "Studio › Note";
  const body = $("#studioBody");
  let preview = !!n.body && n.from_chat;
  const paint = () => {
    body.innerHTML = `
      <div class="view-head"><button class="icon-btn" id="backN" title="Back">←</button><span class="t"></span>
        <button class="icon-btn" id="togN" title="${preview ? "Edit" : "Preview"}">${preview ? "✎" : "👁"}</button>
        <button class="icon-btn" id="delN" title="Delete note">🗑</button></div>
      <div class="note-edit">
        <input id="nTitle" value="${esc(n.title)}" placeholder="Title">
        ${preview ? `<div class="md" style="margin-top:8px">${md(n.body.replace(/\[\d+\]/g, ""))}</div>` : `<textarea id="nBody" placeholder="Write a note… (Markdown works)">${esc(n.body)}</textarea>`}
      </div>
      ${actionsHTML([["src", "⇪ Convert to source"], ["copy", "⧉ Copy"], ["speak", "🔊 Read aloud"]])}`;
    let tmr;
    const save = () => { clearTimeout(tmr); tmr = setTimeout(() => api(`/api/nb/${S.nb.id}/notes/${n.id}`, { method: "PATCH", body: { title: n.title, body: n.body } }), 400); };
    $("#nTitle").oninput = e => { n.title = e.target.value; save(); };
    $("#nBody") && ($("#nBody").oninput = e => { n.body = e.target.value; save(); });
    $("#backN").onclick = () => { S.studio = null; renderStudio(); };
    $("#togN").onclick = () => { preview = !preview; paint(); };
    $("#delN").onclick = async () => {
      if (!confirm("Delete this note?")) return;
      await api(`/api/nb/${S.nb.id}/notes/${n.id}`, { method: "DELETE" });
      S.nb.notes = S.nb.notes.filter(x => x.id !== n.id); S.studio = null; renderStudio();
    };
    bindActions(body, { title: n.title, text: n.body }, {
      src: async () => {
        await api(`/api/nb/${S.nb.id}/notes/${n.id}/to-source`, { method: "POST" });
        toast("Added as a source"); await reloadNb(); renderSources(); ensureOverview(); pollGuides();
      },
      copy: () => { navigator.clipboard.writeText(n.body); toast("Copied"); },
      speak: b => speakText(n.body, b),
    });
  };
  paint();
}

// ---------------------------------------------------------------- modal & settings
let MODAL_CLOSE = null;
function modal(html) { $("#modal").innerHTML = html; $("#modalBack").hidden = false; MODAL_CLOSE = null; }
function closeModal() { $("#modalBack").hidden = true; const f = MODAL_CLOSE; MODAL_CLOSE = null; f?.(); }
$("#modalBack").addEventListener("mousedown", e => { if (e.target.id === "modalBack") closeModal(); });
document.addEventListener("keydown", e => { if (e.key === "Escape") { if (!$("#modalBack").hidden) closeModal(); pop.hidden = true; } });

$("#themeBtn").onclick = () => theme(theme() === "dark" ? "light" : "dark");

$("#settingsBtn").onclick = async () => {
  S.settings = null; S.voices = [];
  await ensureVoices();
  const st = S.settings?.settings || {};
  const models = S.settings?.models || [];
  modal(`<h3>Settings</h3><p class="sub">Everything runs locally. Text comes from your llama.cpp router; voices come from Voxwave.</p>
    <label class="f">Model</label>
    <select id="sModel">${(models.length ? models : [st.model]).map(m => `<option ${m === st.model ? "selected" : ""}>${esc(m)}</option>`).join("")}</select>
    <label class="f">Model server (OpenAI-compatible)</label><input type="text" id="sUrl" value="${esc(st.llm_url)}">
    <label class="f">Audio Overview hosts</label>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">${voiceSelect("sA", st.host_a)}${voiceSelect("sB", st.host_b)}</div>
    <label class="f">Narrator (video overviews, read-aloud)</label>${voiceSelect("sN", st.narrator)}
    <div class="toggle-row"><span>Read chat answers aloud automatically</span><input type="checkbox" id="sSpeak" ${st.speak_answers ? "checked" : ""}></div>
    <p style="color:var(--muted);font-size:12px;margin-top:14px">${S.voices.length} voices found. Chatterbox Turbo sounds the most natural; it starts on first use, frees memory after 10 idle minutes and follows Voxwave's CPU/GPU setting — on CPU it voices about 1 minute of speech per 3 minutes, so long Deep Dives take a while. Kokoro voices are faster than real time.</p>
    <div class="foot"><button class="pill" id="sCancel">Cancel</button><button class="pill primary" id="sSave">Save</button></div>`);
  bindVoicePreviews($("#modal"));
  $("#sCancel").onclick = closeModal;
  $("#sSave").onclick = async () => {
    const s = { llm_url: $("#sUrl").value.trim(), model: $("#sModel").value, host_a: $("#sA").value, host_b: $("#sB").value, narrator: $("#sN").value, speak_answers: $("#sSpeak").checked };
    try { await api("/api/settings", { method: "PUT", body: s }); S.settings.settings = s; toast("Saved"); closeModal(); refreshStudioList(); }
    catch (e) { toast(e.message, true); }
  };
};

// ---------------------------------------------------------------- boot
ensureVoices().then(() => refreshStudioList());
route();
