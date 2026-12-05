const $ = (s) => document.querySelector(s);

const els = {
  modelSelect: $("#model-select"),
  reasoningSelect: $("#reasoning-select"),
  keyDot: $("#key-dot"),
  messages: $("#messages"),
  input: $("#input"),
  editor: $("#editor"),
  highlightCode: $("#highlight-code"),
  highlight: $("#highlight"),
  gutter: $("#gutter"),
  fileName: $("#file-name"),
  dirtyFlag: $("#dirty-flag"),
  langLabel: $("#lang-label"),
  cursorPos: $("#cursor-pos"),
  statusLeft: $("#status-left"),
  divider: $("#divider"),
  editorPane: $("#editor-pane"),
  chatPane: $("#chat-pane") || $("#z-sidebar"),
  layout: $("#layout") || $("#app"),
  sidebar: $("#sidebar"),
  tree: $("#tree"),
  wsRoot: $("#ws-root"),
  tabs: $("#tabs"),
};

let models = [];
let currentModel = "";
let currentReasoningEffort = localStorage.getItem("meteor:reasoningEffort") || "";
let chatHistory = [];
let busy = false;
let savedContent = "";

// Workspace state: { root, name, truncated, files: Map<relPath, {path, size, content, skipReason}> }
let workspace = null;
const collapsedDirs = new Set();

// Projects (meteor_projects)
let currentProjectId = localStorage.getItem("meteor:currentProjectId") || null;
let projectsCache = [];
// Several saved chats per project (stored locally by the main process)
let currentChatId = localStorage.getItem("meteor:currentChatId") || null;
const chatsCache = new Map(); // projectId -> ChatMeta[]
function setCurrentChat(projectId, chatId){
  currentProjectId = projectId || null;
  currentChatId = chatId || null;
  if (currentProjectId) localStorage.setItem("meteor:currentProjectId", currentProjectId); else localStorage.removeItem("meteor:currentProjectId");
  if (currentChatId) localStorage.setItem("meteor:currentChatId", currentChatId); else localStorage.removeItem("meteor:currentChatId");
}
let expandedProjects = new Set(JSON.parse(localStorage.getItem("meteor:expandedProjects") || "[]"));
function persistExpanded(){ try{ localStorage.setItem("meteor:expandedProjects", JSON.stringify([...expandedProjects])); }catch{} }

// Tab state: { id, name, rel (workspace-relative) | null, absPath | null, buffer, savedContent }
let tabs = [];
let activeTabId = null;
let tabSeq = 0;

const ACTIVE_FILE_CAP = 60000;

let autoCreateEnabled = localStorage.getItem("meteor:autoCreate") !== "false";
let buildMode = localStorage.getItem("meteor:buildMode") || "build";
let terminalLog = [];

// ── Uploads: images, videos and PDFs go to the model as media; text/code files as attachments ──
let pendingImages = []; // {id, kind: "image"|"video"|"pdf", name, mime, dataUrl, size}
let imageSeq = 0;
const MAX_IMAGES = 8; // media items per message
const MEDIA_LIMITS = { image: 10 * 1024 * 1024, video: 20 * 1024 * 1024, pdf: 15 * 1024 * 1024 };
const MAX_TOTAL_BYTES = 40 * 1024 * 1024;
const MAX_TEXT_UPLOAD_BYTES = 2 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set(["txt","md","markdown","json","jsonc","yml","yaml","toml","ini","cfg","conf","env","csv","tsv","xml","html","htm","css","scss","sass","less","js","mjs","cjs","jsx","ts","tsx","py","rb","go","rs","java","kt","kts","swift","c","h","cc","cpp","hpp","cs","php","sh","bash","zsh","fish","ps1","sql","graphql","gql","vue","svelte","astro","lua","r","dart","scala","ex","exs","erl","hs","clj","pl","proto","dockerfile","makefile","gradle","log","diff","patch","tex","rst","adoc","lock"]);

let uploadNoticeTimer = null;
// Upload problems show under the composer (the chat log is hidden on the home screen).
function uploadNotice(msg){
  const el = document.getElementById("upload-note");
  if (!el) { addMsg("system", msg); return; }
  el.textContent = String(msg).replace(/^✗\s*/, "");
  el.classList.remove("hidden");
  clearTimeout(uploadNoticeTimer);
  uploadNoticeTimer = setTimeout(() => el.classList.add("hidden"), 7000);
}

function formatBytes(n){
  if (n < 1024) return n+" B";
  if (n < 1024*1024) return (n/1024).toFixed(1)+" KB";
  return (n/1024/1024).toFixed(2)+" MB";
}

function uploadKind(f){
  const type = (f.type || "").toLowerCase();
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  if (type === "application/pdf" || /\.pdf$/i.test(f.name)) return "pdf";
  const ext = (f.name.includes(".") ? f.name.split(".").pop() : f.name).toLowerCase();
  if (type.startsWith("text/") || /(json|xml|javascript|typescript|yaml|toml|x-sh|sql)/.test(type) || TEXT_EXTENSIONS.has(ext)) return "text";
  return null;
}

function renderImagePreview(){
  const wrap = document.getElementById("image-preview");
  if (!wrap) return;
  if (pendingImages.length === 0){ wrap.classList.add("hidden"); wrap.innerHTML=""; return; }
  wrap.classList.remove("hidden");
  wrap.innerHTML = "";
  for (const item of pendingImages){
    const div = document.createElement("div");
    div.className = "img-thumb" + (item.kind !== "image" ? " media-" + item.kind : "");
    div.title = `${item.name} · ${formatBytes(item.size)}`;
    if (item.kind === "image") {
      div.innerHTML = `<img src="${item.dataUrl}" alt="${esc(item.name)}">`;
      div.querySelector("img").addEventListener("click", ()=> window.open(item.dataUrl, "_blank"));
    } else if (item.kind === "video") {
      div.innerHTML = `<video src="${item.dataUrl}" muted preload="metadata" playsinline></video><span class="media-badge" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span>`;
    } else {
      div.innerHTML = `<span class="doc-icon" aria-hidden="true">PDF</span><span class="doc-name">${esc(item.name)}</span>`;
    }
    const rm = document.createElement("button");
    rm.className = "remove";
    rm.title = `Remove ${item.name}`;
    rm.setAttribute("aria-label", rm.title);
    rm.innerHTML = ICONS.close;
    rm.addEventListener("click", ()=> removePendingImage(item.id));
    const size = document.createElement("span");
    size.className = "size";
    size.textContent = formatBytes(item.size);
    div.append(rm, size);
    wrap.append(div);
  }
}

function removePendingImage(id){
  pendingImages = pendingImages.filter(x=>x.id!==id);
  renderImagePreview();
}

function clearPendingImages(){
  pendingImages = [];
  renderImagePreview();
  const inp = document.getElementById("image-input");
  if (inp) inp.value = "";
}

function addTextUpload(f){
  if (f.size > MAX_TEXT_UPLOAD_BYTES) { uploadNotice(`✗ ${f.name} is too large to attach as text (${formatBytes(f.size)} > ${formatBytes(MAX_TEXT_UPLOAD_BYTES)})`); return; }
  if (attachedFiles.length >= MAX_ATTACHED) { uploadNotice(`✗ too many attached files (max ${MAX_ATTACHED}) — remove one first`); return; }
  const reader = new FileReader();
  reader.onload = () => {
    let content = String(reader.result || "");
    if (content.includes("\u0000")) { uploadNotice(`✗ ${f.name} looks like a binary file and can't be attached`); return; }
    if (content.length > ATTACH_FILE_CAP) content = content.slice(0, ATTACH_FILE_CAP) + `\n… (truncated, ${formatBytes(f.size)} total)`;
    let name = f.name;
    for (let n = 2; attachedFiles.some((x) => x.path === name); n++) name = `${f.name} (${n})`;
    if (attachedFiles.length >= MAX_ATTACHED) return;
    attachedFiles.push({ path: name, content, upload: true });
    renderAttachPreview();
  };
  reader.onerror = () => uploadNotice(`✗ failed to read ${f.name}`);
  reader.readAsText(f);
}

function addPendingFiles(fileList){
  const files = Array.from(fileList || []);
  if (!files.length) return;
  let total = pendingImages.reduce((a,b)=>a+b.size,0);
  const unsupported = [];
  for (const f of files){
    const kind = uploadKind(f);
    if (!kind) { unsupported.push(f.name); continue; }
    if (kind === "text") { addTextUpload(f); continue; }
    if (pendingImages.length >= MAX_IMAGES){ uploadNotice(`✗ ${f.name} skipped — up to ${MAX_IMAGES} images, videos or PDFs per message`); continue; }
    if (f.size > MEDIA_LIMITS[kind]){
      uploadNotice(`✗ ${f.name} is too large (${formatBytes(f.size)} > ${formatBytes(MEDIA_LIMITS[kind])} for ${kind === "pdf" ? "PDFs" : kind + "s"})`);
      continue;
    }
    if (total + f.size > MAX_TOTAL_BYTES){
      uploadNotice(`✗ not enough room for ${f.name} (${formatBytes(total+f.size)} > ${formatBytes(MAX_TOTAL_BYTES)} per message)`);
      continue;
    }
    const reader = new FileReader();
    const id = ++imageSeq;
    const { name, size } = f;
    const mime = f.type || (kind === "pdf" ? "application/pdf" : "");
    reader.onload = () => {
      pendingImages.push({ id, kind, name, mime, dataUrl: reader.result, size });
      renderImagePreview();
    };
    reader.onerror = () => uploadNotice(`✗ failed to read ${name}`);
    reader.readAsDataURL(f);
    total += f.size;
  }
  if (unsupported.length) uploadNotice(`✗ can't attach ${unsupported.join(", ")} — supported: images, videos, PDFs, and text or code files`);
}

// Media parts in a stored user message → display list
function mediaFromContent(content){
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const c of content){
    if (c?.type === "image_url" && c.image_url?.url) out.push({ kind: "image", url: c.image_url.url });
    else if (c?.type === "video_url" && c.video_url?.url) out.push({ kind: "video", url: c.video_url.url });
    else if (c?.type === "file" && c.file) out.push({ kind: "pdf", url: c.file.file_data, name: c.file.filename || "document.pdf" });
  }
  return out;
}

/* ── @ file-attach ─────────────────────────────────────────────── */
const MAX_ATTACHED = 6;
const ATTACH_FILE_CAP = 30000;
let attachedFiles = []; // [{path, content}]
let mentionState = null; // {query, start, matches, sel}

function tabContent(rel) {
  const t = tabs.find((x) => x.rel === rel);
  if (!t) return null;
  if (t.id === activeTabId) return els.editor.value;
  return t.buffer ?? t.savedContent ?? null;
}

function attachFileByPath(path) {
  if (!path) return false;
  if (attachedFiles.some((f) => f.path === path)) return true;
  if (attachedFiles.length >= MAX_ATTACHED) {
    addMsg("system", `✗ too many attached files (max ${MAX_ATTACHED}) — remove one first`);
    return false;
  }
  let content = tabContent(path);
  if (content == null && workspace && workspace.files.get(path)?.content != null) {
    content = workspace.files.get(path).content;
  }
  if (content == null) {
    addMsg("system", `✗ can't attach ${path} (no content available)`);
    return false;
  }
  attachedFiles.push({ path, content });
  renderAttachPreview();
  return true;
}

function removeAttachedFile(path) {
  attachedFiles = attachedFiles.filter((f) => f.path !== path);
  renderAttachPreview();
}

function clearAttachedFiles() {
  attachedFiles = [];
  renderAttachPreview();
}

function renderAttachPreview() {
  const wrap = document.getElementById("attach-preview");
  if (!wrap) return;
  if (!attachedFiles.length) { wrap.classList.add("hidden"); wrap.innerHTML = ""; return; }
  wrap.classList.remove("hidden");
  wrap.innerHTML = "";
  for (const f of attachedFiles) {
    const chip = document.createElement("div");
    chip.className = "attach-chip";
    chip.title = f.path;
    chip.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg><span>${esc(f.path)}</span>`;
    const x = document.createElement("button");
    x.className = "remove";
    x.title = "Remove";
    x.innerHTML = `<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M18 6L6 18M6 6l12 12"/></svg>`;
    x.addEventListener("click", () => removeAttachedFile(f.path));
    chip.append(x);
    wrap.append(chip);
  }
}

function getMentionQuery() {
  const el = els.input;
  if (!el) return null;
  const pos = el.selectionStart ?? el.value.length;
  const before = el.value.slice(0, pos);
  const m = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  return { query: m[2], start: pos - m[2].length - 1 };
}

function findMentionMatches(q) {
  const ql = (q || "").toLowerCase();
  const seen = new Set(attachedFiles.map((f) => f.path));
  const out = [];
  // open editor tabs first (most relevant)
  for (const t of tabs) {
    if (!t.rel || seen.has(t.rel) || out.some((o) => o.path === t.rel)) continue;
    const base = t.rel.split("/").pop().toLowerCase();
    if (!ql || t.rel.toLowerCase().includes(ql) || base.includes(ql)) {
      out.push({ path: t.rel, kind: "open", note: t.buffer !== t.savedContent ? "edited" : "" });
    }
  }
  if (workspace) {
    for (const f of workspace.files.values()) {
      if (f.content === null || seen.has(f.path) || out.some((o) => o.path === f.path)) continue;
      const base = f.path.split("/").pop().toLowerCase();
      if (!ql || f.path.toLowerCase().includes(ql) || base.includes(ql)) {
        out.push({ path: f.path, kind: "file", note: `${formatBytes(f.size)}` });
      }
    }
  }
  out.sort((a, b) => {
    const ab = a.path.split("/").pop().toLowerCase();
    const bb = b.path.split("/").pop().toLowerCase();
    const score = (n) => (!ql ? 0 : n.startsWith(ql) ? 0 : n.includes(ql) ? 1 : 2);
    const d = score(ab) - score(bb);
    if (d) return d;
    if ((a.kind === "open") !== (b.kind === "open")) return a.kind === "open" ? -1 : 1;
    return a.path.length - b.path.length;
  });
  return out.slice(0, 8);
}

function hideMentionPopup() {
  mentionState = null;
  document.getElementById("mention-popup")?.classList.add("hidden");
}

function renderMentionPopup() {
  const popup = document.getElementById("mention-popup");
  if (!popup || !mentionState) return;
  popup.innerHTML = "";
  popup.classList.remove("hidden");
  if (!mentionState.matches.length) {
    const d = document.createElement("div");
    d.className = "mention-empty";
    d.textContent = workspace ? "No matching files" : "Open a folder to attach workspace files";
    popup.append(d);
    return;
  }
  mentionState.matches.forEach((item, i) => {
    const b = document.createElement("button");
    b.className = "mention-item" + (i === mentionState.sel ? " sel" : "");
    b.innerHTML = `<span class="mention-kind">${item.kind === "open" ? "open" : "file"}</span><span class="mpath">${esc(item.path)}</span>${item.note ? `<small>${esc(item.note)}</small>` : ""}`;
    b.addEventListener("mousedown", (e) => {
      e.preventDefault();
      acceptMention(item);
    });
    popup.append(b);
  });
  const sel = popup.querySelector(".mention-item.sel");
  if (sel) sel.scrollIntoView({ block: "nearest" });
}

function updateMentionPopup() {
  const q = getMentionQuery();
  if (!q) { hideMentionPopup(); return; }
  const matches = findMentionMatches(q.query);
  if (!matches.length && !workspace && !tabs.some((t) => t.rel)) { hideMentionPopup(); return; }
  const prevSel = mentionState && mentionState.query === q.query ? mentionState.sel : 0;
  mentionState = { query: q.query, start: q.start, matches, sel: Math.min(prevSel, Math.max(0, matches.length - 1)) };
  renderMentionPopup();
}

function mentionMove(d) {
  if (!mentionState || !mentionState.matches.length) return;
  const n = mentionState.matches.length;
  mentionState.sel = (mentionState.sel + d + n) % n;
  renderMentionPopup();
}

function acceptMention(item) {
  if (!mentionState || !item) { hideMentionPopup(); return; }
  const el = els.input;
  const before = el.value.slice(0, mentionState.start);
  const after = el.value.slice(el.selectionStart ?? el.value.length);
  el.value = before + after;
  el.selectionStart = el.selectionEnd = before.length;
  hideMentionPopup();
  attachFileByPath(item.path);
  autoSizeInput();
  el.focus();
}

// @tokens typed manually (never picked from the popup) resolve at send time
function extractMentionTokens(text) {
  const out = [];
  const re = /@([^\s@`*,;:'"()\[\]{}]+)/g;
  let m;
  while ((m = re.exec(text || ""))) {
    if (m[1] && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function resolveMentionToPath(tok) {
  const t = (tok || "").replace(/^\.\//, "");
  if (!t) return null;
  if (workspace && workspace.files.has(t) && workspace.files.get(t).content !== null) return t;
  const tl = t.toLowerCase();
  // unique basename match wins
  const cands = [];
  for (const tab of tabs) {
    if (!tab.rel) continue;
    if (tab.rel.toLowerCase() === tl || tab.rel.split("/").pop().toLowerCase() === tl) cands.push(tab.rel);
  }
  if (workspace) {
    for (const f of workspace.files.values()) {
      if (f.content === null) continue;
      if (f.path.toLowerCase() === tl || f.path.split("/").pop().toLowerCase() === tl) cands.push(f.path);
    }
  }
  const uniq = [...new Set(cands)];
  return uniq.length === 1 ? uniq[0] : null;
}

function attachedBlock(files) {
  if (!files || !files.length) return "";
  let out = "# Attached files — explicitly referenced with @, treat as the primary context for this message\n";
  for (const f of files) {
    const body = clip(f.content ?? "", ATTACH_FILE_CAP, f.path);
    out += `\n=== ${f.path} ===\n\`\`\`${langFor(f.path)}\n${body}\n\`\`\`\n`;
  }
  return out;
}

// Expand internal message shape ({attachments}) to plain API content
function expandMessageForApi(m, keepHeavyMedia = true) {
  const { attachments, ...rest } = m || {};
  if (!keepHeavyMedia && m && m.role === "user" && Array.isArray(rest.content)) {
    rest.content = rest.content.map((c) =>
      c?.type === "video_url" ? { type: "text", text: "[A video was shared earlier in this chat]" }
      : c?.type === "file" ? { type: "text", text: `[A file was shared earlier in this chat: ${c.file?.filename || "document"}]` }
      : c);
  }
  if (m && m.role === "user" && attachments && attachments.length) {
    const block = attachedBlock(attachments);
    if (typeof rest.content === "string") return { ...rest, content: `${block}\n${rest.content}` };
    if (Array.isArray(rest.content)) return { ...rest, content: [{ type: "text", text: block }, ...rest.content] };
  }
  return rest;
}

const BASE_PROMPT =
  "You are Meteor, a helpful coding assistant. Be concise and use full markdown: headings, bold, italic, lists, tables, blockquotes, links, and fenced code blocks with language tags. Always use markdown for structure and readability.";

const WEB_PROTOCOL = `# Web Browsing & Search
You have built-in web tools to fetch live web pages and search the internet:
- fetch_url: Fetch the real-time readable text or markdown content of any URL (websites, articles, docs, APIs, raw code). Use this whenever a user provides or mentions a URL, or when you need reference material from a link.
- search_internet: Search the internet via Browserbase to get fresh, up-to-date information, documentation, news, or answers to queries. Use this proactively whenever current knowledge is required or when researching external libraries/topics.`;

const EDIT_PROTOCOL = `# Editing files
You can write files directly to the user's workspace. To create or modify a file, output ONE fenced block per file:

\`\`\`write:<relative/path/from/workspace/root>
<the ENTIRE new file content>
\`\`\`

Rules:
- Always output the complete file — never abbreviate with "..." or "unchanged".
- One block per file; use the exact relative path from the workspace root.
- Only emit write: blocks for files that actually change; describe the rest in prose.
- Use plain fenced blocks (with a language tag) only for snippets you are NOT writing to disk.`;

const WORKSPACE_TOOLS_HEADER = `# Workspace tools
You have direct access to the user's workspace through tools. Use them instead of guessing paths or asking the user to paste files:
- list_files(path?, depth?, glob?): discover files and directories.
- read_file(path, startLine?, endLine?): read a specific line range.
- search(query, path?, glob?, literal?, caseSensitive?): find text or regex matches.
- project_info(): project name, scripts, package manager and git status.
- git_status(): git branch, ahead/behind, and changed/untracked files.
- git_diff(path?, staged?, maxLines?): unified git diff for the workspace or a file.
- git_log(limit?, path?): recent git commits for the workspace or a file.`;

const WORKSPACE_TOOLS_PROTOCOL = `${WORKSPACE_TOOLS_HEADER}
- edit_file(path, oldText, newText, replaceAll?): replace one exact block of text. PREFERRED for a single small change.
- apply_patch(patch, dryRun?): apply a unified diff or '*** Begin Patch' block. Use for multi-file changes, many hunks, or creating/deleting files.
- move_file(from, to, overwrite?): rename or move a file.
- run_command(command, cwd?, timeoutMs?): run a shell command in the workspace (tests, typecheck, build, linters). Requires user approval before running.

How to edit:
1. Use search or list_files to locate the file, then read_file the relevant range.
2. For one small change, call edit_file with oldText copied exactly from the file (including indentation and 2-3 surrounding lines) and the replacement as newText.
3. For several changes or several files, send one apply_patch section per file:

\`\`\`
--- a/src/file.ts
+++ b/src/file.ts
@@ -12,7 +12,8 @@
 context line
-old line
+new line
 context line
\`\`\`

Rules:
- In edit_file, oldText must appear exactly once unless replaceAll is true.
- In apply_patch, include about 3 unchanged context lines around every change.
- Use exact workspace-relative paths (no leading slash, no absolute paths).
- Do not emit write: blocks while workspace tools are available.
- If a tool reports a mismatch, read the file again and regenerate — never guess.
- Use move_file for renames; do not delete and recreate a file just to move it.
- Only change files the task requires. Do not rewrite whole files for small edits.`;

const WORKSPACE_TOOLS_PROTOCOL_PLAN = `${WORKSPACE_TOOLS_HEADER}

Read-only investigation:
1. Use search or list_files to locate the relevant files.
2. Use read_file to inspect the exact ranges you need.
3. Use project_info when you need scripts or git state.
4. Present the plan and show proposed changes as plain \`\`\`diff fences. Do not modify files — the user will switch to Build to apply them.`;

const TERMINAL_PROTOCOL = `# Terminal commands
To run a terminal command, output ONE fenced block per command:

\`\`\`exec
<single shell command>
\`\`\`

Rules:
- One command per block (e.g. \`npm run build\`, \`ls -la\`, \`node script.js\`)
- Every exec block requires user approval before it runs — never assume it executed
- After approval the output + exit code appear in "Terminal history" below — always check it for errors on your next turn and fix them
- Use plain fences (\`\`\`bash, \`\`\`sh, etc.) for snippets you do NOT want to execute`;

function esc(s) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// Canonical reasoning efforts (same for Sunlight 2 and Sunlight 2 Pro).
// "" = Default (model default, nothing sent to the API).
const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
function effortLabel(e) {
  if (!e || e === "auto" || e === "default") return "Default";
  return e.charAt(0).toUpperCase() + e.slice(1);
}

const ICONS = {
  plus: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>`,
  close: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>`,
  undo: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 8H5v4"/><path d="M5 8a7 7 0 0112 5"/><circle cx="12" cy="12" r="10" opacity=".2"/></svg>`,
  settings: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 009 15a1.65 1.65 0 001-1.51V13a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82-.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 009 9a1.65 1.65 0 001-1.51V7a2 2 0 014 0v.09a1.65 1.65 0 001 1.51z"/></svg>`,
  theme: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/></svg>`,
  logout: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>`,
  chevronDown: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>`,
  chevronRight: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>`,
  chevronUp: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="18 15 12 9 6 15"/></svg>`,
  file: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M13 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>`,
  fileCode: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M13 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V9z"/><polyline points="13 2 13 9 20 9"/><polyline points="9 13 11 15 9 17"/><polyline points="15 13 13 15 15 17"/></svg>`,
  trash: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>`,
  eyeOpen: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>`,
  eyeClosed: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M17.94 17.94A10.94 10.94 0 0112 19C5 19 1 12 1 12a20.3 20.3 0 015.06-6.94"/><path d="M9.53 9.53A3 3 0 0012 15a3 3 0 002.47-1.47"/><path d="M14.12 14.12L9.88 9.88"/><path d="M1 1l22 22"/></svg>`,
  send: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`,
  terminal: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="4" width="20" height="16" rx="2"/><polyline points="8 10 12 14 8 18"/><line x1="14" y1="18" x2="20" y2="18"/></svg>`,
  editor: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="8" y1="9" x2="16" y2="9"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="12" y2="17"/></svg>`,
  layout: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>`,
  search: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`,
  sparkle: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 2l2.4 7.2H22l-6.2 4.5 2.4 7.3L12 16.5 5.8 21l2.4-7.3L2 9.2h7.6z"/></svg>`,
  dot: `<svg width="8" height="8" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" fill="currentColor"/></svg>`,
};
function icon(name, size){ return ICONS[name] || ""; }

function activeTab() {
  return tabs.find((t) => t.id === activeTabId) || null;
}

function statusReady() {
  return workspace ? `ready · ${workspace.name} · ${workspace.files.size} files` : "ready";
}

/* ── Persistent task state ── */
let taskPhase = "idle";
let taskDetail = "Start a task to see progress and verification";
let taskStartedAt = 0;
let taskToolCount = 0;
let taskChangeCount = 0;
let taskTestCount = 0;
let phaseBeforeApproval = "planning";
let activeStop = null;

const TASK_PHASE_LABELS = {
  idle: "Ready",
  planning: "Planning",
  waiting: "Waiting for approval",
  editing: "Editing",
  testing: "Testing",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

function setTaskPhase(phase, detail) {
  taskPhase = phase;
  taskDetail = detail || "";
  const root = document.getElementById("task-state");
  const phaseEl = document.getElementById("task-phase");
  const detailEl = document.getElementById("task-detail");
  if (root) root.dataset.phase = phase;
  if (phaseEl) phaseEl.textContent = TASK_PHASE_LABELS[phase] || phase;
  if (detailEl) { detailEl.textContent = taskDetail; detailEl.title = taskDetail; }
  updateTaskControls();
}

function updateTaskControls() {
  const stop = document.getElementById("task-stop");
  const retry = document.getElementById("task-retry");
  const review = document.getElementById("task-review");
  const revert = document.getElementById("task-revert");
  const checkpoint = document.querySelector(".turn-checkpoint:not(.reverted)");
  const hasDiff = !!checkpoint && (!!checkpoint.querySelector(".diff-wrap") || taskChangeCount > 0 || !!document.querySelector(".file-change,.diff-wrap"));
  if (stop) stop.hidden = !busy;
  if (retry) retry.hidden = taskPhase !== "failed";
  if (review) review.hidden = taskPhase === "waiting" || busy || !hasDiff;
  if (revert) {
    revert.hidden = taskPhase === "waiting" || busy || !checkpoint;
    revert.disabled = !checkpoint;
  }
}

function setBusy(v) {
  busy = v;
  els.statusLeft.textContent = v ? "streaming…" : "ready";
  els.statusLeft.classList.toggle("busy", v);
  if (els.modelSelect) els.modelSelect.disabled = v;
  if (els.reasoningSelect) els.reasoningSelect.disabled = v;
  updateTaskControls();
}

function stopActiveStream() {
  const stop = activeStop;
  activeStop = null;
  if (stop) stop();
  else setBusy(false);
}

function reviewLatestDiff() {
  const target = document.querySelector(".file-change.open") || document.querySelector(".file-change") || document.querySelector(".turn-checkpoint");
  if (!target) return;
  let diff = target.querySelector(".diff-wrap,.tool-diff,.fc-preview");
  if (!diff && target.classList.contains("file-change")) {
    const expand = target.querySelector(".fc-expand");
    expand?.click();
    diff = target.querySelector(".diff-wrap,.tool-diff,.fc-preview");
  }
  if (diff?.classList.contains("hidden")) diff.classList.remove("hidden");
  const scrollTarget = diff || document.querySelector(".tool-diff,.diff-wrap:not(.hidden)") || target;
  scrollTarget.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
}

function revertLatestTurn() {
  document.querySelector(".turn-checkpoint:not(.reverted) .turn-checkpoint-btn.danger")?.click();
}

function retryLastTask() {
  // Renderer hook installed by sendCurrent. Keeping retry separate avoids
  // accidentally submitting a partial message or duplicating attachments.
  window.dispatchEvent(new CustomEvent("meteor:retry-last-task"));
}

function isTestCommand(command = "") {
  return /(?:^|[\s;&|])(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|typecheck|lint|check|build))\b/i.test(command)
    || /(?:^|[\s;&|])(?:npx\s+)?(?:vitest|jest|pytest|tsc|eslint|playwright\s+test|cargo\s+test|go\s+test)\b/i.test(command)
    || /(?:^|[\s;&|])(?:make|cargo|go)\s+(?:test|check|build|lint)\b/i.test(command);
}
function formatUnifiedDiff(oldText, newText, maxLines = 100) {
  const lines = diffLines(oldText, newText);
  const changed = lines.filter((line) => line.type !== "equal");
  const shown = changed.slice(0, maxLines).map((line) => `${line.type === "add" ? "+" : line.type === "del" ? "−" : " "} ${line.text}`);
  return `--- current\n+++ proposed\n${shown.join("\n")}${changed.length > maxLines ? `\n… ${changed.length - maxLines} more changed lines` : ""}`;
}

function inlineFormat(s) {
  s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__(.+?)__/g, "<strong>$1</strong>");
  s = s.replace(/~~(.+?)~~/g, "<del>$1</del>");
  s = s.replace(/\*([^*`]+?)\*/g, "<em>$1</em>");
  s = s.replace(/\b_([^_`\n]+?)_\b/g, "<em>$1</em>");
  s = s.replace(/\[([^\]]+?)\]\(([^)]+?)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  s = s.replace(/&lt;(https?:\/\/[^&]+?)&gt;/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  s = s.replace(/(?<!href=")(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  return s;
}

function renderMarkdown(src) {
  if (!src) return "";
  const codeBlocks = [];
  const inlineCodes = [];
  src = src.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre class="msg-code"><div class="msg-code-head">${esc(lang || "code")}</div><code>${esc(code.trimEnd())}</code></pre>`);
    return `\x00CB${idx}\x00`;
  });
  src = src.replace(/`([^`\n]+?)`/g, (_, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code class="inline">${esc(code)}</code>`);
    return `\x00IC${idx}\x00`;
  });

  const parts = src.split(/(\x00(?:CB|IC)\d+\x00)/);
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i].startsWith("\x00")) {
      parts[i] = parts[i].replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }
  }
  src = parts.join("");

  const lines = src.split("\n");
  let html = "";
  let inUL = false;
  let inOL = false;
  let para = [];

  const flushPara = () => {
    if (para.length) {
      const raw = para.join("\n");
      let inner = inlineFormat(raw);
      inner = inner.replace(/\x00IC(\d+)\x00/g, (_, n) => inlineCodes[Number(n)] || "");
      inner = inner.replace(/\n/g, "<br>");
      html += `<p>${inner}</p>`;
      para = [];
    }
  };
  const closeLists = () => {
    if (inUL) { html += "</ul>"; inUL = false; }
    if (inOL) { html += "</ol>"; inOL = false; }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (/^\x00CB\d+\x00$/.test(trimmed)) {
      flushPara(); closeLists();
      const idx = Number(trimmed.match(/\d+/)[0]);
      html += codeBlocks[idx];
      continue;
    }
    if (trimmed === "") {
      flushPara(); closeLists();
      continue;
    }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara(); closeLists();
      const lvl = h[1].length;
      let inner = inlineFormat(h[2]);
      inner = inner.replace(/\x00IC(\d+)\x00/g, (_, n) => inlineCodes[Number(n)] || "");
      html += `<h${lvl}>${inner}</h${lvl}>`;
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1(\s*\1)*\s*$/.test(line)) {
      flushPara(); closeLists();
      html += "<hr>";
      continue;
    }
    if (/^\s*(?:>|&gt;)\s?(.*)$/.test(line)) {
      flushPara(); closeLists();
      const quotes = [];
      let j = i;
      while (j < lines.length && /^\s*(?:>|&gt;)\s?(.*)$/.test(lines[j])) {
        quotes.push(lines[j].replace(/^\s*(?:>|&gt;)\s?/, ""));
        j++;
      }
      let q = quotes.join("\n");
      q = inlineFormat(q);
      q = q.replace(/\x00IC(\d+)\x00/g, (_, n) => inlineCodes[Number(n)] || "");
      q = q.replace(/\n/g, "<br>");
      html += `<blockquote>${q}</blockquote>`;
      i = j - 1;
      continue;
    }
    if (/^\s*\|\s*.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s|:-]+\|?[\s|:-]*$/.test(lines[i + 1])) {
      flushPara(); closeLists();
      const headerCells = line.split("|").map(s => s.trim()).filter(Boolean);
      html += '<table><thead><tr>';
      headerCells.forEach(c => {
        let inner = inlineFormat(c);
        inner = inner.replace(/\x00IC(\d+)\x00/g, (_, n) => inlineCodes[Number(n)] || "");
        html += `<th>${inner}</th>`;
      });
      html += '</tr></thead><tbody>';
      i += 2;
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
        const cells = lines[i].split("|").map(s => s.trim()).filter(Boolean);
        html += "<tr>";
        cells.forEach(c => {
          let inner = inlineFormat(c);
          inner = inner.replace(/\x00IC(\d+)\x00/g, (_, n) => inlineCodes[Number(n)] || "");
          html += `<td>${inner}</td>`;
        });
        for (let k = cells.length; k < headerCells.length; k++) html += "<td></td>";
        html += "</tr>";
        i++;
      }
      html += "</tbody></table>";
      i--;
      continue;
    }
    let m;
    if (m = line.match(/^\s*[-*+]\s+(.*)$/)) {
      flushPara();
      if (inOL) { html += "</ol>"; inOL = false; }
      if (!inUL) { html += '<ul>'; inUL = true; }
      let inner = inlineFormat(m[1]);
      inner = inner.replace(/\x00IC(\d+)\x00/g, (_, n) => inlineCodes[Number(n)] || "");
      const task = inner.match(/^\[( |x|X)\]\s*(.*)$/);
      if (task) {
        const checked = task[1].toLowerCase() === "x" ? "checked" : "";
        html += `<li class="task"><input type="checkbox" disabled ${checked}> ${task[2]}</li>`;
      } else {
        html += `<li>${inner}</li>`;
      }
      const nxt = lines[i + 1] || "";
      if (!/^\s*[-*+]\s+/.test(nxt)) { html += "</ul>"; inUL = false; }
      continue;
    }
    if (m = line.match(/^\s*\d+\.\s+(.*)$/)) {
      flushPara();
      if (inUL) { html += "</ul>"; inUL = false; }
      if (!inOL) { html += '<ol>'; inOL = true; }
      let inner = inlineFormat(m[1]);
      inner = inner.replace(/\x00IC(\d+)\x00/g, (_, n) => inlineCodes[Number(n)] || "");
      html += `<li>${inner}</li>`;
      const nxt = lines[i + 1] || "";
      if (!/^\s*\d+\.\s+/.test(nxt)) { html += "</ol>"; inOL = false; }
      continue;
    }
    para.push(line);
  }
  flushPara(); closeLists();
  html = html.replace(/\x00IC(\d+)\x00/g, (_, n) => inlineCodes[Number(n)] || "");
  html = html.replace(/\x00CB(\d+)\x00/g, (_, n) => codeBlocks[Number(n)] || "");
  return html || `<p>${esc(src).replace(/\n/g, "<br>")}</p>`;
}
const mdLite = renderMarkdown;

function mdFragment(text) {
  const div = document.createElement("div");
  div.innerHTML = text.trim() ? mdLite(text) : "";
  return div;
}

function updateCenterVisibility() {
  const center = document.getElementById("center-stage");
  const greeting = document.getElementById("greeting");
  const banner = document.getElementById("sub-banner");
  const tpl = document.getElementById("templates");
  const geo = document.getElementById("geo-bg");
  const stage = document.getElementById("stage");
  const composer = document.getElementById("composer-card");
  const bottom = document.getElementById("composer-bottom");
  if (!center || !composer || !bottom) return;
  const hasChat = chatHistory.length > 0 || els.messages.children.length > 1;
  if (greeting) greeting.style.display = hasChat ? "none" : "";
  if (banner) banner.style.display = hasChat ? "none" : "";
  if (tpl) tpl.style.display = hasChat ? "none" : "";
  if (geo) geo.style.display = hasChat ? "none" : "";
  if (hasChat) center.style.paddingBottom = "0";
  else center.style.paddingBottom = "";
  // move composer to bottom after first message
  if (hasChat) {
    if (composer.parentElement !== bottom) {
      const wasFocused = document.activeElement === els.input;
      bottom.append(composer);
      bottom.classList.remove("hidden");
      center.classList.add("composer-moved");
      if (stage) stage.classList.add("has-chat");
      composer.style.animation = "none";
      // force reflow then re-enable
      void composer.offsetHeight;
      composer.style.animation = "";
      if (wasFocused) setTimeout(()=> els.input?.focus(), 10);
    }
  } else {
    if (composer.parentElement === bottom) {
      const wasFocused = document.activeElement === els.input;
      // insert after greeting (second child)
      if (greeting && greeting.nextSibling) center.insertBefore(composer, greeting.nextSibling);
      else center.prepend(composer);
      bottom.classList.add("hidden");
      center.classList.remove("composer-moved");
      if (stage) stage.classList.remove("has-chat");
      if (wasFocused) setTimeout(()=> els.input?.focus(), 10);
    }
  }
}

function addMsg(role, text, opts = {}) {
  const wrap = document.createElement("div");
  wrap.className = `msg ${role}${opts.error ? " error" : ""}`;
  if (opts.chatIndex !== undefined && opts.chatIndex !== null && (role==="user" || role==="assistant")) {
    wrap.dataset.chatIndex = String(opts.chatIndex);
  }
  const head = document.createElement("div");
  head.className = "msg-head";
  head.innerHTML = role === "user" ? `<span style="color:var(--accent);display:inline-flex;vertical-align:middle">${ICONS.dot}</span> you` : role === "system" ? `<span style="color:var(--dim);display:inline-flex;vertical-align:middle">${ICONS.dot}</span> system` : `<span style="color:var(--accent);display:inline-flex;vertical-align:middle">${ICONS.dot}</span> ${esc(opts.label || currentModel || "meteor")}`;
  const body = document.createElement("div");
  body.className = "msg-body";
  const media = [...(opts.media || []), ...(opts.images || []).map((url) => ({ kind: "image", url }))];
  if (media.length) {
    const row = document.createElement("div");
    row.className = "msg-images";
    for (const item of media) {
      if (item.kind === "video") {
        const v = document.createElement("video");
        v.src = item.url;
        v.controls = true;
        v.preload = "metadata";
        v.playsInline = true;
        row.append(v);
      } else if (item.kind === "pdf") {
        const d = document.createElement("span");
        d.className = "attach-chip-static msg-doc";
        d.title = item.name || "PDF";
        d.innerHTML = `<span class="doc-icon" aria-hidden="true">PDF</span><span>${esc(item.name || "document.pdf")}</span>`;
        row.append(d);
      } else {
        const im = document.createElement("img");
        im.src = item.url;
        im.loading = "lazy";
        im.alt = "Attached image";
        im.addEventListener("click", () => window.open(item.url, "_blank"));
        row.append(im);
      }
    }
    body.append(row);
  }
  if (opts.attachments && opts.attachments.length) {
    const row = document.createElement("div");
    row.className = "attach-chips";
    for (const f of opts.attachments) {
      const c = document.createElement("span");
      c.className = "attach-chip-static";
      c.title = f.path;
      c.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg><span>${esc(f.path)}</span>`;
      row.append(c);
    }
    body.append(row);
  }
  if (role === "assistant" && !opts.error) {
    const txt = document.createElement("div");
    txt.innerHTML = text ? mdLite(text) : `<span class="cursor-blink">▌</span>`;
    body.append(txt);
  } else {
    if (text) {
      const t = document.createElement("div");
      t.textContent = text;
      t.style.whiteSpace = "pre-wrap";
      body.append(t);
    } else if (!media.length && !(opts.attachments && opts.attachments.length)) {
      body.textContent = "";
    }
  }
  wrap.append(head, body);
  els.messages.append(wrap);
  els.messages.scrollTop = els.messages.scrollHeight;
  updateCenterVisibility();
  return { wrap, body };
}

function langFor(name) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs"].includes(ext)) return "js";
  if (ext === "json") return "json";
  if (["html", "htm"].includes(ext)) return "html";
  if (ext === "css") return "css";
  if (ext === "py") return "py";
  if (["sh", "bash", "zsh"].includes(ext)) return "sh";
  if (ext === "md") return "md";
  return "plain";
}

const RULES = {
  js: [
    { cls: "tok-comment", re: /\/\/[^\n]*|\/\*[\s\S]*?\*\//y },
    { cls: "tok-string", re: /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/y },
    { cls: "tok-number", re: /\b\d[\d_]*(\.\d+)?([eE][+-]?\d+)?\b|0x[0-9a-fA-F]+\b/y },
    { cls: "tok-keyword", re: /\b(const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|super|this|import|export|from|default|try|catch|finally|throw|async|await|yield|typeof|instanceof|in|of|delete|void|null|undefined|true|false|interface|type|enum|implements|readonly|public|private|protected|static|declare|namespace|as|is|keyof|never|unknown|any|string|number|boolean|symbol|bigint)\b/y },
  ],
  json: [
    { cls: "tok-string", re: /"(?:\\.|[^"\\])*"/y },
    { cls: "tok-number", re: /\b-?\d+(\.\d+)?([eE][+-]?\d+)?\b/y },
    { cls: "tok-keyword", re: /\b(true|false|null)\b/y },
  ],
  html: [
    { cls: "tok-comment", re: /<!--[\s\S]*?-->/y },
    { cls: "tok-string", re: /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/y },
    { cls: "tok-tag", re: /<\/?[a-zA-Z][^>]*>/y },
  ],
  css: [
    { cls: "tok-comment", re: /\/\*[\s\S]*?\*\//y },
    { cls: "tok-string", re: /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/y },
    { cls: "tok-number", re: /\b\d+(\.\d+)?(px|em|rem|%|vh|vw|deg)?\b/y },
  ],
  py: [
    { cls: "tok-comment", re: /#[^\n]*/y },
    { cls: "tok-string", re: /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/y },
    { cls: "tok-number", re: /\b\d+(\.\d+)?\b/y },
    { cls: "tok-keyword", re: /\b(def|class|import|from|as|if|elif|else|for|while|return|yield|try|except|finally|raise|with|pass|break|continue|and|or|not|in|is|lambda|global|nonlocal|assert|async|await|True|False|None|self)\b/y },
  ],
  sh: [
    { cls: "tok-comment", re: /#[^\n]*/y },
    { cls: "tok-string", re: /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/y },
    { cls: "tok-keyword", re: /\b(if|then|else|elif|fi|for|while|do|done|case|esac|function|return|exit|echo|export|source|local|in|select|until)\b/y },
  ],
  md: [
    { cls: "tok-heading", re: /^#{1,6}\s.*/my },
    { cls: "tok-string", re: /`[^`\n]+`|```[\s\S]*?```/y },
  ],
  plain: [],
};

function highlightWhole(code, lang) {
  if (code.length > 220000) return esc(code);
  const rules = RULES[lang] || RULES.plain;
  if (!rules.length) return esc(code);
  let out = "";
  let i = 0;
  while (i < code.length) {
    if (code[i] === "\n") { out += "\n"; i++; continue; }
    let matched = false;
    for (const r of rules) {
      r.re.lastIndex = i;
      const m = r.re.exec(code);
      if (m && m.index === i) {
        out += `<span class="${r.cls}">${esc(m[0])}</span>`;
        i += m[0].length;
        matched = true;
        break;
      }
    }
    if (!matched) { out += esc(code[i]); i++; }
  }
  return out;
}

/* ---------------- diff (unified, subtle glass) ---------------- */
function diffLines(oldStr, newStr) {
  const a = oldStr.split("\n");
  const b = newStr.split("\n");
  // edge: empty file
  if (oldStr === "") return b.map((line, i) => ({ type: i === b.length - 1 && line === "" ? "equal" : "add", text: line, newLine: i + 1 }));
  if (newStr === "") return a.map((line, i) => ({ type: "del", text: line, oldLine: i + 1 }));
  const m = a.length, n = b.length;
  // LCS DP with optimization for large files: limit to 800 lines each for perf
  const max = 800;
  const am = Math.min(m, max), bn = Math.min(n, max);
  const dp = Array(am + 1).fill(null).map(() => Array(bn + 1).fill(0));
  for (let i = am - 1; i >= 0; i--) for (let j = bn - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0, j = 0, oldLine = 1, newLine = 1;
  while (i < am && j < bn) {
    if (a[i] === b[j]) { ops.push({ type: "equal", text: a[i], oldLine, newLine }); i++; j++; oldLine++; newLine++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ type: "del", text: a[i], oldLine }); i++; oldLine++; }
    else { ops.push({ type: "add", text: b[j], newLine }); j++; newLine++; }
  }
  while (i < am) { ops.push({ type: "del", text: a[i], oldLine }); i++; oldLine++; }
  while (j < bn) { ops.push({ type: "add", text: b[j], newLine }); j++; newLine++; }
  // tail beyond max
  if (m > max) for (let k = max; k < m; k++) ops.push({ type: "del", text: a[k], oldLine: k + 1 });
  if (n > max) for (let k = max; k < n; k++) ops.push({ type: "add", text: b[k], newLine: k + 1 });
  return ops;
}

function diffStats(ops) {
  let add = 0, del = 0, eq = 0;
  for (const o of ops) { if (o.type === "add") add++; else if (o.type === "del") del++; else eq++; }
  return { add, del, eq, total: ops.length };
}

function renderDiff(oldStr, newStr, opts = {}) {
  const ops = diffLines(oldStr, newStr);
  const stats = diffStats(ops);
  const wrap = document.createElement("div");
  wrap.className = "diff-wrap";
  const head = document.createElement("div");
  head.className = "diff-head";
  head.innerHTML = `<span class="diff-stat add">+${stats.add}</span><span class="diff-stat del">-${stats.del}</span><span class="diff-file">${esc(opts.path || "")}</span><span class="spacer"></span><span class="diff-hint">${stats.total > 800 ? "truncated" : `${stats.add + stats.del} changes`}</span>`;
  wrap.append(head);
  const body = document.createElement("div");
  body.className = "diff-body";
  // group with 3 lines context, collapse equal runs > 6
  let eqRun = [];
  const flushEq = (force = false) => {
    if (eqRun.length === 0) return;
    if (!force && eqRun.length > 6) {
      for (let k = 0; k < 3; k++) body.append(diffLineEl(eqRun[k]));
      const gap = document.createElement("div");
      gap.className = "diff-gap";
      gap.textContent = `⋯ ${eqRun.length - 6} unchanged lines collapsed ⋯`;
      gap.addEventListener("click", () => {
        gap.remove();
        for (let k = 3; k < eqRun.length - 3; k++) body.append(diffLineEl(eqRun[k]));
        for (let k = eqRun.length - 3; k < eqRun.length; k++) body.append(diffLineEl(eqRun[k]));
      });
      body.append(gap);
      for (let k = eqRun.length - 3; k < eqRun.length; k++) body.append(diffLineEl(eqRun[k]));
    } else {
      for (const o of eqRun) body.append(diffLineEl(o));
    }
    eqRun = [];
  };
  for (const op of ops) {
    if (op.type === "equal") eqRun.push(op);
    else { flushEq(); body.append(diffLineEl(op)); }
  }
  flushEq(true);
  if (ops.length === 0) {
    const empty = document.createElement("div");
    empty.className = "diff-empty";
    empty.textContent = "no changes";
    body.append(empty);
  }
  wrap.append(body);
  return { wrap, ops, stats };
}

function diffLineEl(op) {
  const line = document.createElement("div");
  line.className = `diff-line diff-${op.type}`;
  const gutter = document.createElement("span");
  gutter.className = "diff-gutter";
  const oldN = op.oldLine ? String(op.oldLine).padStart(3, " ") : "   ";
  const newN = op.newLine ? String(op.newLine).padStart(3, " ") : "   ";
  gutter.textContent = `${oldN} ${newN}`;
  const sign = document.createElement("span");
  sign.className = "diff-sign";
  sign.textContent = op.type === "add" ? "+" : op.type === "del" ? "−" : " ";
  const text = document.createElement("span");
  text.className = "diff-text";
  text.textContent = op.text;
  line.append(gutter, sign, text);
  return line;
}

let undoStack = [];
function pushUndo(path, oldContent, extra = {}) {
  undoStack.push({ path, oldContent, ...extra, at: Date.now() });
  if (undoStack.length > 50) undoStack.shift();
  updateUndoUI();
}
function updateUndoUI() {
  const btn = document.getElementById("btn-undo");
  if (!btn) return;
  btn.disabled = undoStack.length === 0;
  btn.title = undoStack.length ? `Undo ${undoStack[undoStack.length - 1].path} (${undoStack.length})` : "Nothing to undo";
  const cnt = document.getElementById("undo-count");
  if (cnt) cnt.textContent = undoStack.length ? String(undoStack.length) : "";
}

async function applyUndoEntry(entry) {
  if (!entry || !workspace) return;
  if (entry.deletePath) {
    try {
      await window.meteorAPI.deleteWorkspaceFile({ root: workspace.root, relPath: entry.deletePath });
    } catch {}
    workspace.files.delete(entry.deletePath);
    const moved = tabs.find((x) => x.rel === entry.deletePath);
    if (moved) await closeTab(moved.id, true);
  }
  if (entry.oldContent !== null && entry.oldContent !== undefined && entry.path) {
    await window.meteorAPI.writeWorkspaceFile({ root: workspace.root, relPath: entry.path, content: entry.oldContent });
    workspace.files.set(entry.path, { path: entry.path, content: entry.oldContent, size: entry.oldContent.length });
    const t = tabs.find((x) => x.rel === entry.path);
    if (t) {
      t.buffer = entry.oldContent;
      t.savedContent = entry.oldContent;
      if (activeTabId === t.id) {
        els.editor.value = entry.oldContent;
        updateHighlight();
      }
    }
  }
}

async function undoLast() {
  const last = undoStack.pop();
  if (!last || !workspace) { updateUndoUI(); return; }
  try {
    await applyUndoEntry(last);
    renderTree();
    refreshGitStatus();
    addMsg("system", `Undid ${last.path || last.deletePath}`);
  } catch (e) {
    addMsg("system", `✗ undo failed ${last.path || last.deletePath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  updateUndoUI();
}

function recordTurnCheckpointChanges(structured, turnChanges) {
  if (!structured || !Array.isArray(structured.files) || structured.dryRun || !turnChanges) return;
  for (const f of structured.files) {
    if (f.action === "create" && f.path) {
      if (!turnChanges.has(f.path)) {
        turnChanges.set(f.path, { action: "create", path: f.path, deletePath: f.path, oldContent: null });
      }
    } else if ((f.action === "update" || f.action === "delete") && f.path && typeof f.before === "string") {
      if (!turnChanges.has(f.path)) {
        turnChanges.set(f.path, { action: f.action, path: f.path, oldContent: f.before });
      }
    } else if (f.action === "move" && f.from && f.path && typeof f.before === "string") {
      const existing = turnChanges.get(f.from);
      if (existing) {
        existing.deletePath = f.path;
      } else {
        turnChanges.set(f.from, { action: "move", path: f.from, deletePath: f.path, oldContent: f.before });
      }
    }
  }
}

function buildTurnCheckpointBar(turnChanges, testRuns = []) {
  const entries = [...turnChanges.values()];
  const bar = document.createElement("section");
  bar.className = "turn-checkpoint task-completion";
  bar.setAttribute("aria-label", "Task completion");

  const main = document.createElement("div");
  main.className = "turn-checkpoint-main";
  const info = document.createElement("span");
  info.className = "turn-checkpoint-info";
  const paths = entries.map((e) => e.deletePath || e.path).filter(Boolean);
  info.textContent = entries.length
    ? `Done · ${entries.length} file${entries.length === 1 ? "" : "s"} changed`
    : "Done · no workspace files changed";
  info.title = paths.join("\n");
  main.append(info);

  const actions = document.createElement("div");
  actions.className = "turn-checkpoint-actions";
  const review = document.createElement("button");
  review.type = "button";
  review.className = "turn-checkpoint-btn";
  review.textContent = "Review diff";
  review.hidden = !entries.length;
  review.addEventListener("click", () => reviewLatestDiff());
  actions.append(review);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "turn-checkpoint-btn danger";
  btn.hidden = !entries.length || !workspace;
  btn.innerHTML = `${ICONS.undo}<span>Revert turn</span>`;
  btn.addEventListener("click", async () => {
    if (!workspace || btn.disabled) return;
    const confirmed = await window.confirmDialog({
      title: "Revert this turn?",
      message: `Restore ${entries.length} changed file${entries.length === 1 ? "" : "s"} to their state before this task. Your current edits in those files will be overwritten.`,
      preview: paths.join("\n"),
      previewLabel: "Files to restore",
      confirmLabel: "Revert turn",
      danger: true,
    });
    if (!confirmed) return;
    btn.disabled = true;
    btn.textContent = "Reverting…";
    let failed = 0;
    for (const entry of [...entries].reverse()) {
      try {
        await applyUndoEntry(entry);
      } catch (e) {
        failed++;
        addMsg("system", `✗ revert failed ${entry.path || entry.deletePath}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    renderTree();
    scheduleWorkspaceRefresh();
    refreshGitStatus();
    if (failed === 0) {
      bar.classList.add("reverted");
      info.textContent = `Reverted ${entries.length} file${entries.length === 1 ? "" : "s"} from this turn`;
      btn.textContent = "Reverted";
      setTaskPhase("done", `Reverted ${entries.length} file${entries.length === 1 ? "" : "s"}`);
    } else {
      btn.disabled = false;
      btn.innerHTML = `${ICONS.undo}<span>Retry revert</span>`;
    }
    updateTaskControls();
  });
  if (entries.length) actions.append(btn);
  main.append(actions);
  bar.append(main);

  const verification = document.createElement("div");
  verification.className = "turn-checkpoint-verification";
  if (testRuns.length) {
    const passed = testRuns.filter((t) => t.ok).length;
    const failed = testRuns.length - passed;
    verification.textContent = `Verification: ${passed} passed · ${failed} failed · ${testRuns.length} check${testRuns.length === 1 ? "" : "s"}`;
  } else {
    verification.textContent = "Verification: no test or build command was run";
  }
  bar.append(verification);

  if (entries.length) {
    const files = document.createElement("details");
    files.className = "turn-files";
    const summary = document.createElement("summary");
    summary.textContent = "Changed files";
    const list = document.createElement("ul");
    for (const path of paths) {
      const item = document.createElement("li");
      item.textContent = path;
      list.append(item);
    }
    files.append(summary, list);
    bar.append(files);
  }
  return bar;
}

function updateHighlight() {
  const lang = langFor(els.fileName.textContent || "untitled");
  els.langLabel.textContent = lang === "plain" ? "plaintext" : lang;
  const code = els.editor.value;
  els.highlightCode.innerHTML = highlightWhole(code, lang) + "\n";
  updateGutter();
}

function updateGutter() {
  const n = els.editor.value.split("\n").length;
  const pad = String(n).length;
  els.gutter.textContent = Array.from({ length: n }, (_, i) => String(i + 1).padStart(pad, " ")).join("\n");
  els.gutter.scrollTop = els.editor.scrollTop;
}

function updateCursorPos() {
  const pos = els.editor.selectionStart ?? 0;
  const before = els.editor.value.slice(0, pos);
  const line = before.split("\n").length;
  const col = before.split("\n").pop().length + 1;
  els.cursorPos.textContent = `${line}:${col}`;
}

function setDirty(v) {
  els.dirtyFlag.classList.toggle("hidden", !v);
  renderTabs();
}

function setFileName(name) {
  els.fileName.textContent = name;
  els.fileName.title = name;
}

/* ---------------- workspace ---------------- */

async function openWorkspace() {
  const scan = await window.meteorAPI.openWorkspace();
  if (!scan) return;
  setWorkspace(scan);
}

function setWorkspace(scan, opts = {}) {
  workspace = {
    root: scan.root,
    name: scan.name,
    truncated: scan.truncated,
    files: new Map(scan.files.map((f) => [f.path, f])),
  };
  collapsedDirs.clear();
  els.wsRoot.textContent = workspace.name;
  els.wsRoot.title = workspace.root;
  els.sidebar?.classList.remove("hidden");
  const ccName = document.getElementById("cc-project-name");
  if (ccName) ccName.textContent = workspace.name || "MeteorCLI";
  renderTree();
  if (!opts.keepBusy) setBusy(false);
  termCwd = scan.root;
  termUpdatePrompt();
  refreshGitStatus();
  updateUndoUI();
  updateCenterVisibility();
}

async function refreshWorkspace(opts = {}) {
  if (!workspace) return;
  const root = workspace.root;
  const scan = await window.meteorAPI.refreshWorkspace(root);
  setWorkspace(scan, { keepBusy: busy });
  // Refresh every clean open tab (unsaved buffers are left alone).
  for (const t of tabs) {
    if (!t.rel || !workspace.files.has(t.rel)) continue;
    if (t.buffer !== t.savedContent) continue;
    const next = workspace.files.get(t.rel).content ?? "";
    if (next === t.savedContent) continue;
    t.buffer = next;
    t.savedContent = next;
    if (t.id === activeTabId) {
      els.editor.value = next;
      savedContent = next;
      setDirty(false);
      updateHighlight();
      updateCursorPos();
    }
  }
  if (opts.notify !== false) addMsg("system", `↻ rescanned workspace · ${workspace.files.size} files`);
}

let workspaceRefreshTimer = null;
function scheduleWorkspaceRefresh() {
  if (workspaceRefreshTimer) return;
  workspaceRefreshTimer = setTimeout(() => {
    workspaceRefreshTimer = null;
    refreshWorkspace({ notify: false }).catch(() => {});
  }, 250);
}

async function closeWorkspace() {
  if (!workspace) return;
  const dirtyRels = tabs.filter((t) => t.rel && t.buffer !== t.savedContent);
  if (dirtyRels.length > 0 && !(await window.confirmDialog({
    title: "Discard unsaved edits?",
    message: `You have unsaved edits in ${dirtyRels.length} workspace file${dirtyRels.length === 1 ? "" : "s"}. Closing will discard them.`,
    preview: dirtyRels.map((t) => t.rel || t.name).join("\n"),
    previewLabel: "Unsaved files",
    confirmLabel: "Discard and close",
    danger: true,
  }))) return;
  window.meteorAPI.closeWorkspace?.();
  workspace = null;
  collapsedDirs.clear();
  els.sidebar.classList.add("hidden");
  for (const t of [...tabs]) if (t.rel) closeTab(t.id, true);
  setBusy(false);
}

/* ── Projects (meteor_projects) ─────────────────────────────── */
function timeAgo(iso){
  if (!iso) return "";
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff/60000);
  if (mins < 1) return "now";
  if (mins < 60) return mins + "m";
  const hrs = Math.floor(mins/60);
  if (hrs < 24) return hrs + "h";
  const days = Math.floor(hrs/24);
  if (days === 1) return "1d";
  if (days < 7) return days + "d";
  if (days < 30) return Math.floor(days/7) + "w";
  return Math.floor(days/30) + "mo";
}

async function refreshProjects(){
  if (!currentUser) { projectsCache = []; renderProjects(); return; }
  try{
    if (!window.meteorAPI?.projects?.list) return;
    const list = await window.meteorAPI.projects.list();
    projectsCache = Array.isArray(list) ? list : [];
    await Promise.all(projectsCache.map(async (p) => {
      try { chatsCache.set(p.id, await window.meteorAPI.chats.list(p.id, plainTitle(p.name))); }
      catch { chatsCache.set(p.id, []); }
    }));
  } catch(e){ console.warn("listProjects", e); projectsCache = []; }
  renderProjects();
}

// Display plain-text for project/chat titles (strips markdown the AI sometimes returns,
// e.g. "## My Title" — also repairs titles saved before the generator sanitizer fix)
function plainTitle(s) {
  return String(s || "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\*{1,3}\s*|\s*\*{1,3}$/g, "")
    .replace(/^_{1,3}\s*|\s*_{1,3}$/g, "")
    .replace(/^["'`\s]+|["'`\s]+$/g, "")
    .trim();
}

function projectLabel(p){
  return (p.folder_path || "").split("/").filter(Boolean).pop() || plainTitle(p.name) || "Project";
}

function renderProjects(){
  const container = document.getElementById("sb-projects");
  const tree = document.getElementById("tree");
  const gitPanel = document.getElementById("git-panel");
  if (!container) return;
  container.innerHTML = "";
  const keepHidden = () => { if (tree) container.append(tree); if (gitPanel) container.append(gitPanel); };
  if (!currentUser){
    const empty = document.createElement("div");
    empty.className = "sb-empty";
    empty.textContent = "Sign in to see your projects";
    container.append(empty);
    keepHidden();
    return;
  }
  if (projectsCache.length === 0){
    const empty = document.createElement("div");
    empty.className = "sb-empty";
    empty.textContent = "Open a folder and send a message to start a project";
    container.append(empty);
    keepHidden();
    return;
  }
  for (const p of projectsCache){
    const chats = chatsCache.get(p.id) || [];
    const isActiveProject = p.id === currentProjectId;
    const isExpanded = !expandedProjects.has("collapsed:" + p.id);
    const group = document.createElement("div");
    group.className = "project-group";
    group.dataset.projectId = p.id;

    const head = document.createElement("div");
    head.className = "proj-head";
    const row = document.createElement("button");
    row.className = "proj-row" + (isActiveProject ? " active" : "");
    row.dataset.projectId = p.id;
    row.title = p.folder_path;
    row.innerHTML = `<span class="chev">${isExpanded ? ICONS.chevronDown : ICONS.chevronRight}</span><span class="proj-name">${esc(projectLabel(p))}</span>`;
    const add = document.createElement("button");
    add.className = "proj-add icon-mini";
    add.title = `New chat in ${projectLabel(p)}`;
    add.setAttribute("aria-label", add.title);
    add.innerHTML = ICONS.plus;
    head.append(row, add);

    const list = document.createElement("div");
    list.className = "project-chats" + (isExpanded ? "" : " hidden");
    if (!chats.length){
      const empty = document.createElement("div");
      empty.className = "sb-empty sb-empty-sm";
      empty.textContent = "No chats yet";
      list.append(empty);
    }
    for (const c of chats){
      const item = document.createElement("button");
      item.className = "sb-history-row" + (isActiveProject && c.id === currentChatId ? " active" : "");
      item.dataset.projectId = p.id;
      item.dataset.chatId = c.id;
      item.title = c.preview || c.title;
      item.innerHTML = `<span>${esc(plainTitle(c.title) || "Untitled chat")}</span><small>${timeAgo(new Date(c.updatedAt).toISOString())}</small>`;
      item.addEventListener("click", () => openChat(p.id, c.id));
      list.append(item);
    }

    row.addEventListener("click", () => {
      const hidden = list.classList.toggle("hidden");
      if (hidden) expandedProjects.add("collapsed:" + p.id); else expandedProjects.delete("collapsed:" + p.id);
      persistExpanded();
      const chev = row.querySelector(".chev");
      if (chev) chev.innerHTML = hidden ? ICONS.chevronRight : ICONS.chevronDown;
    });
    add.addEventListener("click", (e) => { e.stopPropagation(); startNewChat(p.id); });

    group.append(head, list);
    container.append(group);
  }
  keepHidden();
}

async function ensureProjectForCurrentMessage(firstMessage){
  if (!currentUser) return null;
  if (!workspace && !termCwd) return null;
  const folderPath = workspace?.root || termCwd || "";
  if (!folderPath) return null;
  const name = workspace?.name || folderPath.split("/").pop() || "Untitled";
  // check if we already have a project for this folder with currentProjectId matching
  if (currentProjectId){
    const existing = projectsCache.find(p=> p.id === currentProjectId);
    if (existing && existing.folder_path === folderPath){
      // update last_message
      try{ await window.meteorAPI.projects.update(existing.id, { last_message: firstMessage.slice(0,200), preview: firstMessage.slice(0,120) }); } catch{}
      await refreshProjects();
      return existing.id;
    }
  }
  // look for existing project with same folder_path
  const sameFolder = projectsCache.find(p=> p.folder_path === folderPath);
  if (sameFolder){
    if (currentProjectId !== sameFolder.id) setCurrentChat(sameFolder.id, null);
    try{ await window.meteorAPI.projects.update(sameFolder.id, { last_message: firstMessage.slice(0,200), preview: firstMessage.slice(0,120) }); } catch{}
    await refreshProjects();
    return sameFolder.id;
  }
  // create new
  try{
    const proj = await window.meteorAPI.projects.create({ name, folder_path: folderPath, last_message: firstMessage.slice(0,200) });
    setCurrentChat(proj.id, null);
    projectsCache.unshift(proj);
    chatsCache.set(proj.id, []);
    renderProjects();
    return proj.id;
  } catch(e){
    console.warn("createProject", e);
    return null;
  }
}

// Save the open chat (creates it on first save) and refresh the sidebar entry.
async function persistChat(){
  if (!currentProjectId || !chatHistory.length || !window.meteorAPI?.chats) return null;
  try {
    const meta = await window.meteorAPI.chats.save(currentProjectId, currentChatId, chatHistory);
    if (meta?.id) {
      setCurrentChat(currentProjectId, meta.id);
      const list = (chatsCache.get(currentProjectId) || []).filter((c) => c.id !== meta.id);
      chatsCache.set(currentProjectId, [meta, ...list]);
      renderProjects();
    }
    return meta;
  } catch (e) { console.warn("persistChat", e); return null; }
}

async function loadProjectWorkspace(proj){
  if (!proj?.folder_path || workspace?.root === proj.folder_path) return;
  try {
    const scan = await window.meteorAPI.refreshWorkspace(proj.folder_path);
    if (scan && scan.root) setWorkspace(scan);
  } catch (e) { console.warn("load workspace", e); }
}

function renderChatHistory(){
  els.messages.innerHTML = "";
  for (let i = 0; i < chatHistory.length; i++){
    const m = chatHistory[i];
    if (m.role === "user"){
      const txt = typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.map((c)=>c.text||"").join(" ") : String(m.content));
      addMsg("user", txt, { media: mediaFromContent(m.content), attachments: m.attachments || [], chatIndex: i });
    } else if (m.role === "assistant"){
      addMsg("assistant", typeof m.content === "string" ? m.content : String(m.content), { chatIndex: i });
    }
  }
  updateCenterVisibility();
  els.messages.scrollTop = els.messages.scrollHeight;
}

// Open a saved chat: its project folder becomes the workspace and the full history is restored.
async function openChat(projectId, chatId){
  if (busy) { addMsg("system", "Wait for the current reply to finish before switching chats."); return; }
  if (projectId === currentProjectId && chatId === currentChatId && chatHistory.length) return;
  await persistChat();
  const proj = projectsCache.find((p) => p.id === projectId) || await window.meteorAPI.projects.get(projectId).catch(() => null);
  if (!proj) { addMsg("system", "Project not found"); return; }
  setCurrentChat(projectId, chatId);
  renderProjects();
  await loadProjectWorkspace(proj);
  try {
    const msgs = await window.meteorAPI.chats.load(projectId, chatId);
    chatHistory = Array.isArray(msgs) ? msgs : [];
  } catch (e) { console.warn("load chat", e); chatHistory = []; }
  clearAttachedFiles();
  renderChatHistory();
  const cp = document.getElementById("cc-project-name");
  if (cp) cp.textContent = projectLabel(proj);
}

// Start an empty chat in a project; it is saved on the first message.
async function startNewChat(projectId){
  if (busy) return;
  await persistChat();
  const proj = projectId ? projectsCache.find((p) => p.id === projectId) : null;
  setCurrentChat(proj ? proj.id : currentProjectId, null);
  if (proj) await loadProjectWorkspace(proj);
  chatHistory = [];
  clearAttachedFiles();
  els.messages.innerHTML = "";
  updateCenterVisibility();
  renderProjects();
  els.input?.focus();
}

// Kept for older callers: open a project's most recent chat (or a new one).
async function switchProject(id){
  if (!id) return;
  const chats = chatsCache.get(id) || [];
  if (chats.length) await openChat(id, chats[0].id);
  else await startNewChat(id);
}

function buildTreeModel() {
  const root = { dirs: new Map(), files: [] };
  for (const f of workspace.files.values()) {
    const parts = f.path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { dirs: new Map(), files: [] });
      node = node.dirs.get(parts[i]);
    }
    node.files.push(f);
  }
  return root;
}

function renderTree() {
  if (!workspace) return;
  els.tree.innerHTML = "";
  const model = buildTreeModel();
  const activeRel = activeTab()?.rel;

  const renderDir = (node, dirPath, depth, container) => {
    const dirNames = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b));
    for (const name of dirNames) {
      const child = node.dirs.get(name);
      const childPath = dirPath ? `${dirPath}/${name}` : name;
      const collapsed = collapsedDirs.has(childPath);
      const row = document.createElement("div");
      row.className = "tree-row";
      row.style.paddingLeft = 6 + depth * 12 + "px";
      row.innerHTML = `<span class="caret" style="display:inline-flex;vertical-align:middle">${collapsed ? ICONS.chevronRight : ICONS.chevronDown}</span><span>${esc(name)}</span>`;
      row.addEventListener("click", () => {
        if (collapsed) collapsedDirs.delete(childPath);
        else collapsedDirs.add(childPath);
        renderTree();
      });
      container.append(row);
      if (!collapsed) renderDir(child, childPath, depth + 1, container);
    }
    const fileNames = node.files.map((f) => f.path.split("/").pop()).sort((a, b) => a.localeCompare(b));
    for (const fname of fileNames) {
      const rel = dirPath ? `${dirPath}/${fname}` : fname;
      const f = workspace.files.get(rel);
      const row = document.createElement("div");
      row.className = "tree-row" + (rel === activeRel ? " active" : "") + (f.content === null ? " skipped" : "");
      row.style.paddingLeft = 6 + depth * 12 + 12 + "px";
      row.innerHTML = `<span class="tree-icon">·</span><span>${esc(fname)}</span>`;
      row.title = f.content === null ? `${rel} — ${f.skipReason}` : `${rel} — ${f.size} chars`;
      row.addEventListener("click", async () => { await openWorkspaceFile(rel); });
      container.append(row);
    }
  };

  renderDir(model, "", 0, els.tree);
  if (workspace.files.size === 0) {
    const empty = document.createElement("div");
    empty.className = "tree-empty";
    empty.textContent = "no files found";
    els.tree.append(empty);
  }
  if (workspace.truncated) {
    const note = document.createElement("div");
    note.className = "tree-empty";
    note.textContent = "scan truncated at 4000 files";
    els.tree.append(note);
  }
}

async function openWorkspaceFile(rel, contentOverride) {
  const content = contentOverride !== undefined ? contentOverride : (workspace.files.get(rel)?.content ?? "");
  let t = tabs.find((x) => x.rel === rel);
  if (t) {
    if (t.buffer !== t.savedContent && t.buffer !== content && !(await window.confirmDialog({
      title: "Discard unsaved edits?",
      message: `Opening ${rel} will discard your unsaved changes.`,
      preview: rel,
      confirmLabel: "Discard changes",
      danger: true,
    }))) return;
  } else {
    t = { id: ++tabSeq, name: rel.split("/").pop(), rel, absPath: null, buffer: content, savedContent: content };
    tabs.push(t);
  }
  t.buffer = content;
  t.savedContent = content;
  activateTab(t.id);
}

/* ---------------- tabs ---------------- */

function activateTab(id) {
  if (!editorVisible) setEditorVisible(true, { silent: true });
  const prev = activeTab();
  if (prev && prev.id !== id) prev.buffer = els.editor.value;
  activeTabId = id;
  const t = activeTab();
  if (!t) return;
  els.editor.value = t.buffer;
  savedContent = t.savedContent;
  setFileName(t.rel || t.name || "untitled");
  setDirty(els.editor.value !== savedContent);
  updateHighlight();
  updateCursorPos();
  renderTabs();
  renderTree();
}

async function closeTab(id, force = false) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;
  const t = tabs[idx];
  if (!force && t.buffer !== t.savedContent && !(await window.confirmDialog({
    title: "Discard unsaved edits?",
    message: `Closing ${t.rel || t.name} will discard your unsaved changes.`,
    preview: t.rel || t.name,
    confirmLabel: "Discard and close",
    danger: true,
  }))) return;
  tabs.splice(idx, 1);
  if (activeTabId === id) {
    const next = tabs[Math.min(idx, tabs.length - 1)];
    if (next) activateTab(next.id);
    else {
      activeTabId = null;
      els.editor.value = "";
      savedContent = "";
      setFileName("untitled");
      setDirty(false);
      updateHighlight();
      updateCursorPos();
      renderTabs();
      renderTree();
    }
  } else {
    renderTabs();
  }
}

function renderTabs() {
  if (!els.tabs) return;
  els.tabs.innerHTML = "";
  els.tabs.classList.toggle("hidden", tabs.length === 0);
  for (const t of tabs) {
    const el = document.createElement("div");
    el.className = "tab" + (t.id === activeTabId ? " active" : "");
    const name = document.createElement("span");
    name.textContent = t.rel || t.name;
    el.append(name);
    if (t.id === activeTabId && els.editor.value !== t.savedContent) {
      const dot = document.createElement("span");
      dot.className = "tab-dirty";
      dot.innerHTML = ICONS.dot;
      el.append(dot);
    }
    const close = document.createElement("span");
    close.className = "tab-close";
    close.innerHTML = ICONS.close;
    close.title = "close";
    close.addEventListener("click", async (e) => {
      e.stopPropagation();
      await closeTab(t.id);
    });
    el.append(close);
    el.title = t.rel || t.absPath || t.name;
    el.addEventListener("click", () => activateTab(t.id));
    els.tabs.append(el);
  }
}

/* ---------------- file open/save ---------------- */

async function openFile() {
  const res = await window.meteorAPI.openFile();
  if (!res) return;
  const name = res.filePath.split("/").pop() || res.filePath;
  let t = tabs.find((x) => x.absPath === res.filePath);
  if (t) {
    if (t.buffer !== t.savedContent && !(await window.confirmDialog({
      title: "Discard unsaved edits?",
      message: `Opening another file will discard your unsaved changes in ${t.name}.`,
      preview: t.name,
      confirmLabel: "Discard changes",
      danger: true,
    }))) return;
    t.buffer = res.content;
    t.savedContent = res.content;
    activateTab(t.id);
  } else {
    t = { id: ++tabSeq, name, rel: null, absPath: res.filePath, buffer: res.content, savedContent: res.content };
    tabs.push(t);
    activateTab(t.id);
  }
}

async function saveFile() {
  const t = activeTab();
  if (!t) return;
  const content = els.editor.value;
  t.buffer = content;
  if (workspace && t.rel) {
    const old = workspace.files.get(t.rel)?.content ?? t.savedContent;
    if (old !== content) pushUndo(t.rel, old ?? "");
    try {
      await window.meteorAPI.writeWorkspaceFile({ root: workspace.root, relPath: t.rel, content });
    } catch (err) {
      addMsg("system", `✗ failed to save ${t.rel}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const f = workspace.files.get(t.rel);
    if (f) {
      f.content = content;
      f.size = content.length;
    }
    refreshGitStatus();
  } else {
    const res = await window.meteorAPI.saveFile({ content, filePath: t.absPath ?? undefined });
    if (!res) return;
    t.absPath = res.filePath;
    t.name = res.filePath.split("/").pop() || res.filePath;
    setFileName(t.name);
  }
  t.savedContent = content;
  savedContent = content;
  setDirty(false);
  renderTabs();
  updateUndoUI();
}

let untitledSeq = 0;

function newFile() {
  untitledSeq += 1;
  const t = {
    id: ++tabSeq,
    name: untitledSeq === 1 ? "untitled" : `untitled-${untitledSeq}`,
    rel: null,
    absPath: null,
    buffer: "",
    savedContent: "",
  };
  tabs.push(t);
  activateTab(t.id);
  els.editor.focus();
}

/* ---------------- AI context ---------------- */

function clip(s, cap, label) {
  if (s.length <= cap) return s;
  return s.slice(0, cap) + `\n… [${label} truncated — ${s.length - cap} of ${s.length} chars omitted]`;
}

function pushTerminalLog(cmd, output, exitCode) {
  terminalLog.push({ cmd, output: (output || "").slice(-8000), exitCode, at: Date.now() });
  if (terminalLog.length > 12) terminalLog.shift();
}

function terminalContext() {
  if (!terminalLog.length) return "";
  let out = "# Terminal history — check here for errors (most recent last)\n";
  for (const e of terminalLog.slice(-6)) {
    const body = clip(e.output || "(no output)", 6000, e.cmd);
    out += `\n$ ${e.cmd}\n${body}\n[exit ${e.exitCode}${e.exitCode !== 0 ? " — ERROR" : ""}]\n`;
  }
  return out;
}

function activeFileOverride() {
  const t = activeTab();
  if (workspace && t?.rel && els.editor.value !== t.savedContent) {
    return { path: t.rel, content: els.editor.value };
  }
  return null;
}

function workspaceTreeText() {
  const paths = [...workspace.files.keys()].sort();
  const MAX_LINES = 100;
  const groups = new Map();
  const roots = [];
  for (const p of paths) {
    const i = p.indexOf("/");
    if (i === -1) { roots.push(p); continue; }
    const top = p.slice(0, i);
    let g = groups.get(top);
    if (!g) { g = { count: 0, sample: [] }; groups.set(top, g); }
    g.count++;
    if (g.sample.length < 5) g.sample.push(p);
  }
  const lines = [];
  for (const r of roots.slice(0, 20)) lines.push(r);
  for (const [top, g] of groups) {
    lines.push(`${top}/ (${g.count} files)`);
    for (const s of g.sample) lines.push(`  ${s.slice(top.length + 1)}`);
    if (g.count > g.sample.length) lines.push(`  … +${g.count - g.sample.length} more`);
    if (lines.length > MAX_LINES) break;
  }
  return lines.slice(0, MAX_LINES).join("\n");
}

function workspaceContext() {
  let out = `# Workspace\nRoot: ${workspace.root}\nFiles: ${workspace.files.size}${workspace.truncated ? " (scan truncated)" : ""}\n`;
  out += `\n# Project tree (compact map — use list_files or search to inspect anything not shown)\n${workspaceTreeText()}\n`;
  if (workspace.truncated) out += "\n(scan truncated — some directories may be missing; use list_files to inspect them)\n";

  // Tools read from disk, so the only file contents the model cannot get on its
  // own are unsaved editor buffers. Include those verbatim.
  const override = activeFileOverride();
  const seen = new Set();
  const buffers = [];
  if (override) {
    buffers.push(override);
    seen.add(override.path);
  }
  for (const t of tabs) {
    if (!t.rel || seen.has(t.rel) || t.buffer === t.savedContent) continue;
    seen.add(t.rel);
    buffers.push({ path: t.rel, content: t.buffer });
  }
  if (buffers.length) {
    out += "\n# Unsaved editor buffers (not on disk yet — tools read from disk, so re-read a file before patching it)\n";
    for (const b of buffers) {
      out += `\n=== ${b.path} ===\n${clip(b.content ?? "", ACTIVE_FILE_CAP, b.path)}\n`;
    }
  }
  return out;
}

function singleFileContext() {
  const t = activeTab();
  const source = t?.rel ? null : t;
  if (!source || !els.editor.value) return null;
  const name = source.absPath || source.name;
  return `# Open file: ${name}\n\`\`\`${langFor(name)}\n${clip(els.editor.value, ACTIVE_FILE_CAP, name)}\n\`\`\`\n`;
}

function buildSystemMessage() {
  return buildSystemMessageBase() + (window.meteorExt?.instructions?.() || "");
}

function buildSystemMessageBase() {
  const modeNote = buildMode === "plan"
    ? "\n\n# Mode: PLAN — read-only. You may use list_files, read_file and search to investigate, but do NOT call apply_patch and do NOT write files. Describe the plan, name each file that would change, and show the proposed diffs as plain ```diff fences. The user will switch to Build to apply them."
    : "\n\n# Mode: BUILD — you may call apply_patch to create or modify files. New files are created automatically; changes are applied only when the patch matches the current file.";
  const contextNote = "\n\n# Codebase awareness\n- The Workspace section gives the root, a compact tree and any unsaved editor buffers. Use list_files, read_file and search to get file contents instead of assuming them.\n- A user message may start with an \"# Attached files\" block — files the user explicitly referenced with @. Treat those as primary context and read them before editing.";
  if (workspace) {
    const tools = buildMode === "plan" ? WORKSPACE_TOOLS_PROTOCOL_PLAN : WORKSPACE_TOOLS_PROTOCOL;
    return `${BASE_PROMPT}${modeNote}\n\n${tools}\n\n${WEB_PROTOCOL}\n\n${TERMINAL_PROTOCOL}${contextNote}\n\n${workspaceContext()}\n\n${terminalContext()}`;
  }
  const single = singleFileContext();
  if (single) return `${BASE_PROMPT}${modeNote}\n\n${WEB_PROTOCOL}\n\n${EDIT_PROTOCOL}\n\n${TERMINAL_PROTOCOL}${contextNote}\n\n${single}\n\n${terminalContext()}`;
  return `${BASE_PROMPT}${modeNote}\n\n${WEB_PROTOCOL}\n\n${EDIT_PROTOCOL}\n\n${TERMINAL_PROTOCOL}\n\n${terminalContext()}`;
}

/* ---------------- AI file edits ---------------- */

const WRITE_BLOCK_RE = /```write:[ \t]*([^\n`]+?)[ \t]*\n([\s\S]*?)\n?```/g;
const EXEC_BLOCK_RE = /```exec[ \t]*([^\n]*)\n([\s\S]*?)\n?```/g;

function normalizeEditPath(raw) {
  const p = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!p || p.startsWith("/") || p.split("/").includes("..")) return null;
  return p;
}

function extractEdits(text) {
  const edits = [];
  WRITE_BLOCK_RE.lastIndex = 0;
  let m;
  while ((m = WRITE_BLOCK_RE.exec(text))) {
    const path = normalizeEditPath(m[1]);
    edits.push({ raw: m[0], path, content: m[2], applied: false });
  }
  return edits;
}

function extractExecs(text) {
  const execs = [];
  EXEC_BLOCK_RE.lastIndex = 0;
  let m;
  while ((m = EXEC_BLOCK_RE.exec(text))) {
    const cmd = (m[1] + "\n" + m[2]).trim().replace(/^:\s*/, "");
    if (!cmd) continue;
    execs.push({ raw: m[0], cmd, approved: false, executed: false, output: "" });
  }
  return execs;
}

function isImportantEdit(edit) {
  if (!edit.path) return true;
  if (!workspace) return true;
  if (/^\.env(\.|$)/.test(edit.path)) return true;
  if (/\.key$|\.pem$|\.p12$/.test(edit.path)) return true;
  if (workspace.files.has(edit.path)) return true;
  return false;
}

function shouldAutoCreate(edit) {
  if (buildMode === "plan") return false;
  return autoCreateEnabled && !isImportantEdit(edit);
}

function setBuildMode(mode) {
  buildMode = mode === "plan" ? "plan" : "build";
  localStorage.setItem("meteor:buildMode", buildMode);
  document.querySelectorAll("#mode-seg [data-mode]").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === buildMode);
    b.setAttribute("aria-pressed", String(b.dataset.mode === buildMode));
  });
  const hint = document.getElementById("mode-hint");
  if (hint) hint.textContent = buildMode === "plan" ? "Plan · no workspace edits" : "Build · edits applied in workspace";
  const chk = document.getElementById("chk-auto");
  if (chk) {
    chk.disabled = buildMode === "plan";
    chk.parentElement.style.opacity = buildMode === "plan" ? "0.5" : "1";
    chk.parentElement.title = buildMode === "plan" ? "Auto-create off in plan mode" : "Auto-create new files";
  }
}

async function applyEdit(edit) {
  if (!workspace || !edit.path) return false;
  const old = workspace.files.get(edit.path)?.content ?? null;
  try {
    if (old !== null) {
      const confirmed = await window.confirmDialog({
        title: `Overwrite ${edit.path}?`,
        message: "Review the proposed changes. The current version will remain available through Undo and Revert turn.",
        preview: formatUnifiedDiff(old, edit.content),
        previewLabel: "Current → proposed",
        confirmLabel: "Overwrite file",
        danger: true,
      });
      if (!confirmed) return false;
    }
    if (old !== null) pushUndo(edit.path, old);
    await window.meteorAPI.writeWorkspaceFile({ root: workspace.root, relPath: edit.path, content: edit.content });
    edit.applied = true;
    workspace.files.set(edit.path, { path: edit.path, content: edit.content, size: edit.content.length });
    renderTree();
    await openWorkspaceFile(edit.path, edit.content);
    addMsg("system", `✓ wrote ${edit.path}`);
    refreshGitStatus();
    return true;
  } catch (err) {
    // rollback undo push if failed and it was new file (old null) we still pushed? remove last if old null and failed
    if (old !== null && undoStack.length && undoStack[undoStack.length - 1].path === edit.path) {
      // keep it for undo, but we pushed before write, so if write failed we should pop the push we just did? Actually we want to keep old for retry, so don't pop.
    }
    addMsg("system", `✗ failed to write ${edit.path}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function buildEditBlock(edit) {
  const box = document.createElement("div");
  box.className = "file-change";
  if (shouldAutoCreate(edit) && edit.applied) box.classList.add("auto-applied");
  const oldContent = edit.path && workspace ? (workspace.files.get(edit.path)?.content ?? (edit.applied ? null : null)) : null;
  const hasOld = oldContent !== null && oldContent !== undefined;
  const isNewFile = !hasOld && edit.path && workspace && !workspace.files.has(edit.path);
  let add = 0, del = 0;
  if (hasOld) {
    const ops = diffLines(oldContent, edit.content);
    const st = diffStats(ops);
    add = st.add; del = st.del;
  } else if (edit.content) {
    const lines = edit.content.split("\n");
    // count lines ignoring final empty trailing line
    add = lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  }
  const fileName = edit.path ? edit.path.split("/").pop() : "invalid";
  const dirPart = edit.path && edit.path.includes("/") ? edit.path.slice(0, edit.path.lastIndexOf("/")) : "";
  // header - IDE style
  const head = document.createElement("div");
  head.className = "file-change-head";
  head.title = edit.path || "invalid path";
  const icon = document.createElement("span");
  icon.className = "fc-icon";
  const ext = (fileName.split(".").pop() || "").toLowerCase();
  const codeExts = ["js","ts","tsx","jsx","py","json","html","css","md","sh","go","rs","cjs","mjs"];
  icon.innerHTML = codeExts.includes(ext) ? ICONS.fileCode : ICONS.file;
  const nameWrap = document.createElement("span");
  nameWrap.className = "fc-name";
  nameWrap.innerHTML = `<span class="fc-file">${esc(fileName)}</span>${dirPart ? `<span class="fc-dir">${esc(dirPart)}</span>` : ""}`;
  nameWrap.title = edit.path || "";
  const stats = document.createElement("span");
  stats.className = "fc-stats";
  if (add || del) {
    stats.innerHTML = `${add ? `<span class="add">+${add}</span>` : ""}${del ? `<span class="del">−${del}</span>` : ""}`;
  } else if (isNewFile && add) {
    stats.innerHTML = `<span class="add">+${add}</span>`;
  }
  const badge = document.createElement("span");
  badge.className = "fc-badge";
  if (!edit.path || !workspace) {
    badge.textContent = "no workspace";
    badge.classList.add("warn");
  } else if (shouldAutoCreate(edit) && edit.applied) {
    badge.textContent = "✓";
    badge.classList.add("ok");
    badge.title = "auto-created";
  } else if (isImportantEdit(edit) && edit.path && workspace) {
    badge.textContent = hasOld ? "•" : "new";
    badge.classList.add("warn");
    badge.title = hasOld ? "Needs apply — overwrites existing file" : "New file";
  } else {
    badge.style.display = "none";
  }
  const btn = document.createElement("button");
  btn.className = "fc-apply";
  if (!edit.path || !workspace) {
    btn.textContent = "—";
    btn.disabled = true;
  } else {
    const auto = shouldAutoCreate(edit);
    btn.textContent = edit.applied ? "applied" : auto ? "…" : "Apply";
    btn.disabled = edit.applied || (auto && !edit.applied);
    if (edit.applied) btn.classList.add("applied");
  }
  const expand = document.createElement("span");
  expand.className = "fc-expand";
  expand.innerHTML = ICONS.chevronRight;
  expand.title = "Show diff";
  head.append(icon, nameWrap, badge, stats, btn, expand);
  // click header toggles diff (unless apply button clicked)
  let diffWrap = null;
  let expanded = false;
  const toggleExpand = async () => {
    if (!edit.path || !workspace) return;
    expanded = !expanded;
    expand.innerHTML = expanded ? ICONS.chevronDown : ICONS.chevronRight;
    if (diffWrap) diffWrap.classList.toggle("hidden", !expanded);
    if (expanded && !diffWrap) {
      if (hasOld) {
        const { wrap } = renderDiff(oldContent, edit.content, { path: edit.path });
        diffWrap = wrap;
      } else {
        const pre = document.createElement("pre");
        pre.className = "fc-preview";
        pre.textContent = edit.content.slice(0, 6000) + (edit.content.length > 6000 ? "\n… truncated" : "");
        diffWrap = document.createElement("div");
        diffWrap.className = "diff-wrap";
        diffWrap.append(pre);
      }
      diffWrap.classList.remove("hidden");
      box.append(diffWrap);
      // auto open in editor on expand
      await openWorkspaceFile(edit.path, edit.content);
    }
  };
  head.addEventListener("click", async (e) => {
    if (e.target === btn || btn.contains(e.target)) return;
    await toggleExpand();
  });
  // apply
  btn.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (edit.applied) return;
    btn.textContent = "…";
    const ok = await applyEdit(edit);
    if (ok) {
      btn.textContent = "applied";
      btn.classList.add("applied");
      btn.disabled = true;
      badge.textContent = "✓";
      badge.classList.remove("warn");
      badge.classList.add("ok");
      // update stats to applied state
      if (diffWrap) diffWrap.classList.add("applied");
    } else {
      btn.textContent = "Apply";
    }
  });
  // open file on name click (also toggle)
  nameWrap.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (edit.path && workspace) await openWorkspaceFile(edit.path, edit.content);
    await toggleExpand();
  });
  box.append(head);
  return box;
}

function extractEditsLive(text) {
  const edits = [];
  let idx = 0;
  while (true) {
    const start = text.indexOf("```write:", idx);
    if (start === -1) break;
    const nl = text.indexOf("\n", start);
    if (nl === -1) break;
    const pathRaw = text.slice(start + "```write:".length, nl).trim();
    const path = normalizeEditPath(pathRaw);
    const contentStart = nl + 1;
    const nextFence = text.indexOf("\n```", contentStart);
    const nextWrite = text.indexOf("```write:", contentStart);
    let contentEnd, isComplete;
    if (nextFence !== -1 && (nextWrite === -1 || nextFence < nextWrite)) {
      contentEnd = nextFence;
      isComplete = true;
    } else if (nextWrite !== -1) {
      contentEnd = nextWrite;
      // trim trailing newline before next block
      if (text[contentEnd - 1] === "\n") contentEnd -= 1;
      isComplete = false;
    } else {
      if (text.endsWith("```")) {
        const lastFence = text.lastIndexOf("\n```");
        if (lastFence >= contentStart) { contentEnd = lastFence; isComplete = true; }
        else { contentEnd = text.length - 3; isComplete = true; }
      } else {
        contentEnd = text.length;
        isComplete = false;
      }
    }
    let content = text.slice(contentStart, contentEnd);
    if (content.endsWith("\n```")) content = content.slice(0, -4);
    if (content.endsWith("```")) content = content.slice(0, -3);
    edits.push({ path, raw: text.slice(start, contentEnd + (isComplete ? 4 : 0)), content, isComplete, applied: false, _livePath: pathRaw });
    if (!isComplete) break;
    idx = contentEnd + 4;
    if (idx >= text.length) break;
  }
  // dedupe by path keep last
  const byPath = new Map();
  for (const e of edits) { if (e.path) byPath.set(e.path, e); else byPath.set(`__invalid_${Math.random()}`, e); }
  return [...byPath.values()];
}

function buildLiveFileCard(edit) {
  // reuse buildEditBlock but mark incomplete
  const card = buildEditBlock(edit);
  if (edit.isComplete === false) {
    const badge = card.querySelector(".fc-badge");
    if (badge) { badge.textContent = "writing…"; badge.className = "fc-badge warn"; badge.style.display = ""; }
    const btn = card.querySelector(".fc-apply");
    if (btn) { btn.textContent = "…"; btn.disabled = true; }
    card.classList.add("live-writing");
  }
  return card;
}

function buildExecBlock(exec) {
  const box = document.createElement("div");
  box.className = "msg-exec";
  const head = document.createElement("div");
  head.className = "msg-exec-head";
  const icon = document.createElement("span");
  icon.innerHTML = ICONS.terminal;
  icon.style.color = "var(--accent)";
  icon.style.display = "inline-flex";
  const cmd = document.createElement("span");
  cmd.className = "exec-cmd";
  cmd.textContent = exec.cmd;
  cmd.title = exec.cmd;
  head.append(icon, cmd);
  const btnApprove = document.createElement("button");
  btnApprove.className = "btn-apply";
  const btnDeny = document.createElement("button");
  btnDeny.textContent = "deny";
  btnDeny.className = "btn-deny";
  const out = document.createElement("pre");
  out.className = "exec-out hidden";
  const status = document.createElement("span");
  status.className = "exec-status";
  const updateButtons = () => {
    if (exec.executed) {
      btnApprove.textContent = "ran ✓";
      btnApprove.disabled = true;
      btnApprove.classList.add("applied");
      btnDeny.style.display = "none";
    } else if (exec.denied) {
      btnApprove.style.display = "none";
      btnDeny.textContent = "denied";
      btnDeny.disabled = true;
    } else {
      btnApprove.textContent = "approve & run";
      btnDeny.textContent = "deny";
    }
  };
  updateButtons();
  btnApprove.addEventListener("click", async () => {
    if (exec.executed || exec.denied) return;
    if (!termVisible) setTerminalVisible(true);
    exec.approved = true;
    btnApprove.textContent = "running…";
    btnApprove.disabled = true;
    btnDeny.disabled = true;
    out.classList.remove("hidden");
    out.textContent = "";
    status.textContent = "running…";
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let buf = "";
    let full = "";
    const flush = () => {
      if (buf) {
        out.textContent += termStripAnsi(buf);
        buf = "";
        out.scrollTop = out.scrollHeight;
        termAppend("out", termStripAnsi(out.textContent.slice(-4000)));
      }
    };
    const offData = window.meteorAPI.termOnData(id, (chunk) => {
      full += chunk;
      buf += chunk;
      if (buf.includes("\n") || buf.length > 300) flush();
      const termOut = document.getElementById("term-output");
      if (termOut) {
        const div = document.createElement("div");
        div.className = "term-line out";
        div.textContent = termStripAnsi(chunk);
        termOut.append(div);
        termOut.scrollTop = termOut.scrollHeight;
      }
    });
    const offExit = window.meteorAPI.termOnExit(id, (code) => {
      flush();
      pushTerminalLog(exec.cmd, full, code);
      offData(); offExit(); offClear();
      exec.executed = true;
      status.textContent = code === 0 ? "done ✓" : `exit ${code}`;
      status.className = code === 0 ? "edit-ok" : "edit-fail";
      termAppend(code === 0 ? "out" : "err", `▶ ${exec.cmd} — exit ${code}`);
      termUpdatePrompt();
      updateButtons();
    });
    const offClear = window.meteorAPI.termOnClear(id, () => {
      out.textContent = "";
    });
    termAppendPrompt(exec.cmd);
    try {
      await window.meteorAPI.termExec(id, exec.cmd);
    } catch (e) {
      const msg = String(e);
      out.textContent += `\n${msg}`;
      pushTerminalLog(exec.cmd, msg, 1);
      offData(); offExit(); offClear();
      exec.executed = true;
      status.textContent = "error";
      status.className = "edit-fail";
      updateButtons();
    }
  });
  btnDeny.addEventListener("click", () => {
    if (exec.executed || exec.denied) return;
    exec.denied = true;
    status.textContent = "denied";
    status.className = "edit-fail";
    updateButtons();
  });
  head.append(status, btnApprove, btnDeny);
  box.append(head, out);
  return box;
}

/* ---------------- Tool activity (web search, page reads, MCP tools) ---------------- */
const TOOL_ICONS = {
  search: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>`,
  globe: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/></svg>`,
  tool: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 00-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 005.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/></svg>`,
  edit: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/></svg>`,
  file: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V9z"/><path d="M13 2v7h7"/></svg>`,
  terminal: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>`,
  git: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 009 9"/></svg>`,
  check: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`,
  alert: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.01"/></svg>`,
  chev: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>`,
};

function describeToolCall(call, args) {
  const tool = call.tool || "";
  if (tool === "search_internet" || (call.name || "").endsWith("search_internet")) {
    const q = String(args.query || args.q || "").trim();
    return { icon: "search", running: "Searching the web", done: "Searched the web", failed: "Web search failed", detail: q ? `“${q}”` : "" };
  }
  if (tool === "fetch_url" || (call.name || "").endsWith("fetch_url")) {
    let host = "", path = "";
    try { const u = new URL(String(args.url || "")); host = u.hostname.replace(/^www\./, ""); path = (u.pathname + u.search).replace(/\/$/, ""); } catch { host = String(args.url || "page"); }
    return { icon: "globe", running: `Reading ${host}`, done: `Read ${host}`, failed: `Couldn't read ${host}`, detail: path, href: String(args.url || "") };
  }
  if (call.server === "workspace" || String(call.name || "").startsWith("workspace__")) {
    const p = String(args.path || args.file_path || args.file || "");
    if (tool === "list_files") {
      return { icon: "file", running: "Listing files", done: "Listed files", failed: "Couldn't list files", detail: p || "workspace root" };
    }
    if (tool === "read_file") {
      const start = args.startLine ?? args.start_line ?? args.start;
      const end = args.endLine ?? args.end_line ?? args.end;
      const range = start ? `:${start}${end ? `-${end}` : ""}` : "";
      return { icon: "file", running: `Reading ${p}`, done: `Read ${p}`, failed: `Couldn't read ${p}`, detail: range };
    }
    if (tool === "search") {
      const q = String(args.query || args.q || "").trim();
      return { icon: "search", running: "Searching workspace", done: "Searched workspace", failed: "Workspace search failed", detail: q ? `“${q}”` : "" };
    }
    if (tool === "project_info") {
      return { icon: "tool", running: "Inspecting project", done: "Inspected project", failed: "Couldn't inspect project", detail: String(args.path || "") };
    }
    if (tool === "edit_file") {
      const oldText = String(args.oldText || args.old_text || args.old_string || "").trim();
      const snippet = oldText.split("\n")[0].slice(0, 60);
      return { icon: "edit", running: `Editing ${p}`, done: `Edited ${p}`, failed: `Couldn't edit ${p}`, detail: snippet };
    }
    if (tool === "move_file") {
      const from = String(args.from || args.path || "");
      const to = String(args.to || args.newPath || args.new_path || "");
      return { icon: "edit", running: `Moving ${from}`, done: `Moved ${from}`, failed: `Couldn't move ${from}`, detail: to ? `→ ${to}` : "" };
    }
    if (tool === "apply_patch") {
      const patch = String(args.patch || args.diff || "");
      const paths = [...patch.matchAll(/^\+\+\+\s+(?:b\/)?([^\t\n]+)/gm)]
        .map((m) => m[1].trim())
        .filter((x) => x && x !== "/dev/null");
      const detail = paths.length ? paths.slice(0, 3).join(", ") + (paths.length > 3 ? ` +${paths.length - 3}` : "") : "";
      return { icon: "edit", running: "Applying patch", done: "Applied patch", failed: "Patch rejected", detail };
    }
    if (tool === "git_status") {
      return { icon: "git", running: "Checking git status", done: "Checked git status", failed: "git status failed", detail: "" };
    }
    if (tool === "git_diff") {
      const staged = args.staged || args.cached ? " (staged)" : "";
      return { icon: "git", running: `Inspecting git diff${staged}`, done: `Inspected git diff${staged}`, failed: "git diff failed", detail: p };
    }
    if (tool === "git_log") {
      return { icon: "git", running: "Reading git log", done: "Read git log", failed: "git log failed", detail: p || (args.limit ? `last ${args.limit}` : "") };
    }
    if (tool === "run_command") {
      const cmd = String(args.command || args.cmd || "").trim();
      return { icon: "terminal", running: "Running command", done: "Ran command", failed: "Command failed", detail: cmd.slice(0, 80) };
    }
  }
  const label = String(tool).replace(/[_-]+/g, " ");
  return { icon: "tool", running: `Running ${label}`, done: `Ran ${label}`, failed: `${label} failed`, detail: call.server && call.server !== "mcp" ? call.server : "" };
}

function buildDiffPreview(text, maxLines = 240) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const wrap = document.createElement("div");
  wrap.className = "tool-diff";
  const shown = lines.slice(0, maxLines);
  shown.forEach((line, index) => {
    if (index === shown.length - 1 && line === "") return;
    const row = document.createElement("div");
    let cls = "ctx";
    if (/^(\+\+\+|---|\*\*\*|diff --git|index )/.test(line)) cls = "meta";
    else if (line.startsWith("@@")) cls = "hunk";
    else if (line.startsWith("+")) cls = "add";
    else if (line.startsWith("-")) cls = "del";
    row.className = `tool-diff-line ${cls}`;
    row.textContent = line || " ";
    wrap.append(row);
  });
  if (lines.length > shown.length) {
    const more = document.createElement("div");
    more.className = "tool-diff-line meta";
    more.textContent = `… ${lines.length - shown.length} more lines`;
    wrap.append(more);
  }
  return wrap;
}

function buildEditPreview(oldText, newText) {
  const wrap = document.createElement("div");
  wrap.className = "tool-diff";
  const add = (text, cls, max) => {
    const lines = String(text || "").replace(/\r\n/g, "\n").split("\n").slice(0, max);
    for (const line of lines) {
      const row = document.createElement("div");
      row.className = `tool-diff-line ${cls}`;
      row.textContent = `${cls === "del" ? "-" : "+"}${line}`;
      wrap.append(row);
    }
  };
  add(oldText, "del", 80);
  add(newText, "add", 80);
  return wrap;
}

function buildToolPreview(call, args) {
  const tool = call.tool || "";
  const isWorkspace = call.server === "workspace" || String(call.name || "").startsWith("workspace__");
  if (!isWorkspace) return null;
  if (tool === "apply_patch") {
    const patch = String(args.patch || args.diff || args.input || "");
    return patch ? buildDiffPreview(patch) : null;
  }
  if (tool === "edit_file") {
    const oldText = String(args.oldText || args.old_text || args.old_string || args.find || "");
    const newText = String(args.newText || args.new_text || args.new_string || args.replace || "");
    return oldText || newText ? buildEditPreview(oldText, newText) : null;
  }
  return null;
}

function buildMcpToolBlock(call) {
  let args = {};
  try { args = call.parsedArgs ?? JSON.parse(call.arguments || "{}"); } catch {}
  const d = describeToolCall(call, args || {});
  const row = document.createElement("div");
  row.className = "tool-row";
  row.dataset.state = "running";
  row.dataset.toolId = call.id;

  const head = document.createElement("button");
  head.type = "button";
  head.className = "tool-row-head";
  head.setAttribute("aria-expanded", String(consequential));
  head.title = d.href || call.name || "";
  head.innerHTML =
    `<span class="tool-ico" aria-hidden="true">${TOOL_ICONS[d.icon]}</span>` +
    `<span class="tool-title"></span>` +
    `<span class="tool-detail"></span>` +
    `<span class="tool-status" aria-hidden="true"><span class="tool-spinner"></span></span>` +
    `<span class="tool-chev" aria-hidden="true">${TOOL_ICONS.chev}</span>`;
  head.querySelector(".tool-title").textContent = d.running;
  head.querySelector(".tool-detail").textContent = d.detail;

  const body = document.createElement("div");
  const isWorkspaceCall = call.server === "workspace" || String(call.name || "").startsWith("workspace__");
  const consequential = tool === "run_command"
    || (isWorkspaceCall && ["edit_file", "apply_patch", "move_file"].includes(tool))
    || (!isWorkspaceCall && !["fetch_url", "search_internet"].includes(tool));
  body.className = `tool-body${consequential ? "" : " hidden"}`;
  const preview = buildToolPreview(call, args);
  if (preview) {
    body.append(preview);
  } else {
    const argLine = document.createElement("div");
    argLine.className = "tool-args";
    if (d.href) {
      argLine.textContent = d.href;
    } else {
      const entries = Object.entries(args || {});
      argLine.textContent = entries.length ? entries.map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n") : "";
    }
    body.append(argLine);
  }
  const out = document.createElement("pre");
  out.className = "tool-out";
  out.textContent = "Waiting for result…";
  body.append(out);

  head.addEventListener("click", () => {
    const open = body.classList.toggle("hidden") === false;
    head.setAttribute("aria-expanded", String(open));
    row.classList.toggle("open", open);
  });

  row.classList.toggle("open", consequential);
  row.append(head, body);
  row._desc = d;
  row._out = out;
  return row;
}

function toolSummaryLine(text, className) {
  const el = document.createElement("div");
  el.className = "tool-summary-line" + (className ? " " + className : "");
  el.textContent = text;
  return el;
}

function toolFileButton(path, label) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "tool-file-path";
  btn.textContent = label || path;
  btn.title = `Open ${path}`;
  btn.addEventListener("click", async () => {
    if (!workspace || !workspace.files.has(path)) return;
    await openWorkspaceFile(path);
  });
  return btn;
}

function buildToolSummary(structured) {
  if (!structured || typeof structured !== "object") return null;
  if (structured.ok === false) {
    return toolSummaryLine(String(structured.error || "Tool failed"), "error");
  }
  const wrap = document.createElement("div");
  wrap.className = "tool-summary";

  // run_command -> command, exit code, duration
  if (structured.kind === "run_command") {
    const statusText = structured.timedOut
      ? `timed out (${structured.durationMs}ms)`
      : `exit ${structured.exitCode ?? "?"} · ${structured.durationMs}ms`;
    wrap.append(toolSummaryLine(`$ ${structured.command}`, "mono"));
    wrap.append(toolSummaryLine(`${statusText}${structured.cwd && structured.cwd !== "." ? ` · in ${structured.cwd}` : ""}${structured.truncated ? " · output truncated" : ""}`, structured.ok ? "" : "error"));
    return wrap;
  }

  // git_status -> branch + changed files
  if (structured.kind === "git_status") {
    const sync = [structured.ahead ? `↑${structured.ahead}` : "", structured.behind ? `↓${structured.behind}` : ""].filter(Boolean).join(" ");
    wrap.append(toolSummaryLine(`branch ${structured.branch}${sync ? ` ${sync}` : ""} · ${structured.clean ? "clean" : `${structured.total} changed`}`));
    for (const f of (structured.files || []).slice(0, 12)) {
      const row = document.createElement("div");
      row.className = "tool-file";
      const badge = document.createElement("span");
      badge.className = "tool-file-action";
      badge.textContent = f.status.trim() || "M";
      row.append(badge, toolFileButton(f.path, f.path));
      wrap.append(row);
    }
    if ((structured.total || 0) > 12) wrap.append(toolSummaryLine(`… and ${structured.total - 12} more`));
    return wrap;
  }

  // git_diff -> diff preview
  if (structured.kind === "git_diff") {
    if (structured.empty) {
      wrap.append(toolSummaryLine(`No ${structured.staged ? "staged " : ""}changes${structured.path ? ` in ${structured.path}` : ""}`));
    } else {
      wrap.append(toolSummaryLine(`${structured.totalLines} diff line${structured.totalLines === 1 ? "" : "s"}${structured.truncated ? " (truncated)" : ""}`));
      wrap.append(buildDiffPreview(structured.diff, 120));
    }
    return wrap;
  }

  // git_log -> commits list
  if (structured.kind === "git_log") {
    const commits = structured.commits || [];
    wrap.append(toolSummaryLine(`${commits.length} commit${commits.length === 1 ? "" : "s"}${structured.path ? ` for ${structured.path}` : ""}`));
    for (const c of commits.slice(0, 10)) {
      wrap.append(toolSummaryLine(`${c.hash} · ${c.date} · ${c.subject}`));
    }
    return wrap;
  }

  // apply_patch -> one row per changed file
  if (Array.isArray(structured.files)) {
    for (const f of structured.files) {
      const row = document.createElement("div");
      row.className = "tool-file";
      const badge = document.createElement("span");
      badge.className = `tool-file-action ${f.action || "update"}`;
      badge.textContent = f.action === "create" ? "A" : f.action === "delete" ? "D" : f.action === "move" ? "R" : "M";
      badge.title = f.action || "update";
      const stat = document.createElement("span");
      stat.className = "tool-file-stat";
      if (f.added) {
        const s = document.createElement("span");
        s.className = "add";
        s.textContent = `+${f.added}`;
        stat.append(s);
      }
      if (f.removed) {
        const s = document.createElement("span");
        s.className = "del";
        s.textContent = `−${f.removed}`;
        stat.append(s);
      }
      row.append(badge, toolFileButton(f.path, f.from ? `${f.from} → ${f.path}` : f.path), stat);
      wrap.append(row);
    }
    return wrap;
  }

  // search -> match count and clickable file:line rows
  if (Array.isArray(structured.matches)) {
    const count = structured.matches.length;
    wrap.append(toolSummaryLine(`${count} match${count === 1 ? "" : "es"}${structured.truncated ? " (truncated)" : ""}`));
    for (const m of structured.matches.slice(0, 10)) {
      const row = document.createElement("div");
      row.className = "tool-match";
      const text = document.createElement("span");
      text.className = "tool-match-text";
      text.textContent = String(m.text || "").trim();
      text.title = String(m.text || "");
      row.append(toolFileButton(m.path, `${m.path}:${m.line}`), text);
      wrap.append(row);
    }
    if (count > 10) wrap.append(toolSummaryLine(`… and ${count - 10} more`));
    return wrap;
  }

  // list_files -> directory summary
  if (Array.isArray(structured.entries)) {
    const dirs = structured.entries.filter((e) => e.type === "dir").length;
    const files = structured.entries.length - dirs;
    wrap.append(toolSummaryLine(
      `${files} file${files === 1 ? "" : "s"}, ${dirs} director${dirs === 1 ? "y" : "ies"}${structured.truncated ? " (truncated)" : ""}`,
    ));
    return wrap;
  }

  // project_info -> package, git and scripts
  if (Array.isArray(structured.topLevel)) {
    const pkg = structured.package || {};
    const git = structured.git;
    const head = [pkg.name, pkg.version ? `v${pkg.version}` : "", structured.packageManager].filter(Boolean).join(" ");
    wrap.append(toolSummaryLine(head || String(structured.name || structured.root || "project")));
    if (git) {
      wrap.append(toolSummaryLine(`branch ${git.branch} · ${git.dirty ? `${git.dirty} changed file${git.dirty === 1 ? "" : "s"}` : "clean"}`));
    }
    const scripts = pkg.scripts && typeof pkg.scripts === "object" ? Object.keys(pkg.scripts) : [];
    if (scripts.length) {
      wrap.append(toolSummaryLine(`scripts: ${scripts.slice(0, 10).join(", ")}${scripts.length > 10 ? "…" : ""}`));
    }
    const dirs = structured.topLevel.slice(0, 12).map((e) => e.name + (e.type === "dir" ? "/" : ""));
    if (dirs.length) wrap.append(toolSummaryLine(dirs.join("  ")));
    return wrap;
  }

  // read_file -> path + range
  if (structured.path !== undefined && structured.totalLines !== undefined) {
    const line = document.createElement("div");
    line.className = "tool-summary-line";
    line.append(toolFileButton(structured.path, structured.path));
    const meta = document.createElement("span");
    meta.textContent = structured.totalLines > 0
      ? ` · lines ${structured.startLine}–${structured.endLine} of ${structured.totalLines}${structured.truncated ? " (request more with startLine/endLine)" : ""}`
      : " · empty file";
    line.append(meta);
    wrap.append(line);
    return wrap;
  }

  return null;
}

function updateMcpToolResult(row, result, isError, structured) {
  if (!row) return;
  const d = row._desc || {};
  row.dataset.state = isError ? "error" : "done";
  const title = row.querySelector(".tool-title");
  if (title) title.textContent = isError ? d.failed : d.done;
  const status = row.querySelector(".tool-status");
  if (status) status.innerHTML = isError ? TOOL_ICONS.alert : TOOL_ICONS.check;
  if (row._out) {
    if (structured && structured.kind === "run_command") {
      row._out.textContent = (structured.output || "(no output)").slice(0, 8000);
    } else {
      const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      row._out.textContent = (text || "No output").slice(0, 8000).trim() || "No output";
    }
  }

  const summary = buildToolSummary(structured);
  if (summary) {
    const body = row.querySelector(".tool-body");
    if (body && row._out && row._out.parentElement === body) body.insertBefore(summary, row._out);
    else if (body) body.append(summary);
    // Successful edits deserve to be visible immediately, and the tree/editor
    // should reflect what just changed on disk.
    if (structured && Array.isArray(structured.files) && structured.kind !== "git_status") {
      if (body) body.classList.remove("hidden");
      row.classList.add("open");
      const head = row.querySelector(".tool-row-head");
      if (head) head.setAttribute("aria-expanded", "true");
      if (!structured.dryRun && !row._undoPushed) {
        row._undoPushed = true;
        // Tool results carry the pre-edit content so Ctrl+Z can restore it.
        for (const f of structured.files) {
          if (f.action === "create" && f.path) {
            pushUndo(f.path, null, { deletePath: f.path });
          } else if ((f.action === "update" || f.action === "delete") && typeof f.before === "string") {
            pushUndo(f.path, f.before);
          } else if (f.action === "move" && typeof f.before === "string" && f.from) {
            pushUndo(f.from, f.before, { deletePath: f.path });
          }
        }
      }
      if (!structured.dryRun) {
        let retargeted = false;
        for (const f of structured.files) {
          if (f.action !== "move" || !f.from) continue;
          const tab = tabs.find((t) => t.rel === f.from);
          if (tab) {
            tab.rel = f.path;
            tab.name = f.path.split("/").pop();
            retargeted = true;
          }
        }
        if (retargeted) renderTabs();
        scheduleWorkspaceRefresh();
      }
    }
  }
}

/* ---------------- Git status (sidebar) ---------------- */
let gitStatusCache = null;
async function refreshGitStatus() {
  const el = document.getElementById("git-status");
  const list = document.getElementById("git-file-list");
  const statEl = document.getElementById("git-stat");
  if (!el || !list) return;
  try {
    const res = await window.meteorAPI.git.status();
    if (!res.ok) {
      el.textContent = res.error && res.error.includes("not a git repo") ? "not a repo" : res.error || "no git";
      list.innerHTML = "";
      if (statEl) statEl.textContent = "";
      gitStatusCache = null;
      return;
    }
    gitStatusCache = res;
    const files = res.files || [];
    el.textContent = files.length ? `${files.length} changed` : "clean";
    el.title = (res.log || "").slice(0, 300);
    if (statEl) statEl.textContent = (res.diffStat || "").split("\n").slice(0, 3).join(" · ").slice(0, 120);
    list.innerHTML = "";
    for (const f of files.slice(0, 80)) {
      const row = document.createElement("div");
      row.className = "git-row";
      const dot = document.createElement("span");
      dot.className = `git-dot ${f.staged !== " " && f.staged !== "?" ? "staged" : ""} ${f.unstaged !== " " ? "unstaged" : ""}`;
      dot.textContent = f.status.trim() || "·";
      dot.title = `staged:${f.staged} unstaged:${f.unstaged}`;
      const name = document.createElement("span");
      name.className = "git-path";
      name.textContent = f.path;
      name.title = f.path;
      row.append(dot, name);
      row.addEventListener("click", async () => {
        // show diff in editor or in tool block
        try {
          const diffRes = await window.meteorAPI.git.diffFile(f.path, false);
          if (diffRes.ok && diffRes.diff) {
            // open in editor as diff preview
            const tab = { id: ++tabSeq, name: `${f.path} (diff)`, rel: null, absPath: null, buffer: diffRes.diff, savedContent: diffRes.diff };
            tabs.push(tab);
            activateTab(tab.id);
          } else {
            addMsg("system", diffRes.error || "no diff");
          }
        } catch (e) { addMsg("system", String(e)); }
      });
      list.append(row);
    }
    if (files.length === 0) {
      const empty = document.createElement("div");
      empty.className = "git-empty";
      empty.textContent = "working tree clean";
      list.append(empty);
    }
  } catch (e) {
    el.textContent = "git error";
    if (list) list.innerHTML = `<div class="git-empty">${esc(String(e))}</div>`;
  }
}

async function renderAssistantFinal(body, text) {
  body.innerHTML = "";
  const edits = extractEdits(text);
  const execs = extractExecs(text);
  for (const edit of edits) {
    if (shouldAutoCreate(edit)) {
      await applyEdit(edit);
    }
  }
  const pending = edits.filter((e) => e.path && workspace && !e.applied);
  const autoCount = edits.filter((e) => e.applied).length;
  if (edits.length > 1) {
    const bar = document.createElement("div");
    bar.className = "apply-all-bar";
    const label = document.createElement("span");
    if (autoCount > 0 && pending.length > 0) {
      label.textContent = `${autoCount} auto-created, ${pending.length} need apply`;
    } else if (autoCount > 0) {
      label.textContent = `${autoCount} file(s) auto-created ✓`;
      label.className = "edit-ok";
    } else {
      label.textContent = `${edits.length} file changes proposed`;
    }
    bar.append(label);
    if (pending.length > 0) {
      const btnAll = document.createElement("button");
      btnAll.textContent = `apply remaining ${pending.length}`;
      btnAll.addEventListener("click", async () => {
        btnAll.disabled = true;
        btnAll.textContent = "writing…";
        for (const edit of pending) {
          if (!edit.applied) await applyEdit(edit);
        }
        btnAll.textContent = "done";
        await renderAssistantFinal(body, text);
      });
      bar.append(btnAll);
    }
    body.append(bar);
  } else if (autoCount === 1 && edits.length === 1) {
    const note = document.createElement("div");
    note.className = "apply-all-bar";
    note.style.borderStyle = "solid";
    note.style.background = "transparent";
    const label = document.createElement("span");
    label.className = "edit-ok";
    label.textContent = `✓ auto-created ${edits[0].path}`;
    note.append(label);
    body.append(note);
  }
  if (execs.length > 1) {
    const bar = document.createElement("div");
    bar.className = "apply-all-bar";
    bar.style.borderColor = "var(--border)";
    const label = document.createElement("span");
    label.textContent = `${execs.length} terminal commands — each needs approval`;
    label.style.color = "var(--dim)";
    bar.append(label);
    body.append(bar);
  }
  const blocks = [];
  WRITE_BLOCK_RE.lastIndex = 0;
  let mm;
  while ((mm = WRITE_BLOCK_RE.exec(text))) blocks.push({ type: "write", index: mm.index, end: mm.index + mm[0].length, raw: mm[0] });
  EXEC_BLOCK_RE.lastIndex = 0;
  while ((mm = EXEC_BLOCK_RE.exec(text))) blocks.push({ type: "exec", index: mm.index, end: mm.index + mm[0].length, raw: mm[0] });
  blocks.sort((a, b) => a.index - b.index);
  let last = 0;
  let editIdx = 0;
  let execIdx = 0;
  for (const b of blocks) {
    const before = text.slice(last, b.index);
    if (before.trim()) body.append(mdFragment(before));
    if (b.type === "write") {
      const edit = edits[editIdx++];
      if (edit) body.append(buildEditBlock(edit));
    } else {
      const exec = execs[execIdx++];
      if (exec) body.append(buildExecBlock(exec));
    }
    last = b.end;
  }
  const tail = text.slice(last);
  if (tail.trim()) body.append(mdFragment(tail));
  if (!body.childNodes.length) body.innerHTML = `<span class="cursor-blink">▌</span>`;
}

/* ---------------- chat ---------------- */

let lastSubmittedRequest = null;

function retryLastPrompt() {
  const snapshot = lastSubmittedRequest;
  if (busy || !snapshot) return;
  chatHistory.splice(snapshot.historyLength);
  const messages = [...els.messages.querySelectorAll(".msg")];
  messages.slice(-2).forEach((message) => message.remove());
  sendCurrent(snapshot);
}

async function sendCurrent(retryRequest = null) {
  if (!currentUser) {
    addMsg("system", "Please sign in to use Meteor — authentication required.");
    showAuthOverlay();
    return;
  }
  const raw = retryRequest ? retryRequest.text : els.input.value;
  let text = raw.trim();
  const hasImages = retryRequest ? retryRequest.pendingImages.length > 0 : pendingImages.length > 0;
  if ((!text && !hasImages && !(retryRequest ? retryRequest.attachments.length : attachedFiles.length)) || busy) return;
  // slash commands only when no images
  if (!retryRequest && !hasImages) {
    if (text === "/clear" || text === "/new") {
      els.input.value = "";
      autoSizeInput();
      document.getElementById("btn-clear")?.click();
      return;
    }
    if (text === "/help") {
      els.input.value = "";
      autoSizeInput();
      addMsg("system", "/model [name] — switch model (glm-5.4)\n/reasoning [default|minimal|low|medium|high|xhigh] — set reasoning effort (current: " + effortLabel(currentReasoningEffort) + ")\n/clear — clear chat\n/help — show this" + (window.meteorExt?.helpLines?.() || ""));
      return;
    }
    if (text === "/model" || text.startsWith("/model ")) {
      const target = text.slice(6).trim();
      els.input.value = "";
      autoSizeInput();
      if (!target) {
        const cur = models.find((m) => m.key === currentModel);
        addMsg("system", `Current: ${cur ? `${cur.name}${""}` : currentModel} (${currentModel}) · reasoning: ${effortLabel(currentReasoningEffort)}. Available models: ${models.map((m) => `${m.key} (${m.name})`).join(", ")} · reasoning: default, ${REASONING_EFFORTS.join(", ")}`);
      } else {
        const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
        let f = models.find((m) => m.key.toLowerCase() === target.toLowerCase() || m.name.toLowerCase() === target.toLowerCase());
        if (!f) f = models.find((m) => norm(m.key) === norm(target) || norm(m.name) === norm(target));
        if (f) {
          currentModel = f.key;
          els.modelSelect.value = currentModel;
          localStorage.setItem("meteor:chatModel", currentModel);
          addMsg("system", `switched to ${f.name} · reasoning: ${effortLabel(currentReasoningEffort)}`);
        } else {
          addMsg("system", `Unknown model "${target}". Available: ${models.map((m) => m.key).join(", ")}`);
        }
      }
      return;
    }
    if (text === "/reasoning" || text.startsWith("/reasoning ")) {
      const target = text.slice("/reasoning".length).trim().toLowerCase();
      els.input.value = "";
      autoSizeInput();
      const allowed = ["", "auto", "default", ...REASONING_EFFORTS];
      if (!target) {
        addMsg("system", `Reasoning effort: ${effortLabel(currentReasoningEffort)} (Default = model default). Available: ${allowed.filter(Boolean).join(", ")}`);
        if (els.reasoningSelect) els.reasoningSelect.focus();
      } else if (!allowed.includes(target)) {
        addMsg("system", `Unknown reasoning "${target}". Available: ${allowed.filter(Boolean).join(", ")}`);
      } else {
        const next = target === "auto" || target === "default" ? "" : target;
        currentReasoningEffort = next;
        localStorage.setItem("meteor:reasoningEffort", next);
        if (els.reasoningSelect) els.reasoningSelect.value = next;
        addMsg("system", `reasoning effort → ${effortLabel(next)}`);
      }
      return;
    }
  }
  // extension slash commands expand into their prompt template
  if (!retryRequest && !hasImages) {
    const expanded = window.meteorExt?.expandCommand?.(text);
    if (expanded) text = expanded;
  }
  // block uploads the selected model can't read (e.g. a text-only model)
  if (pendingImages.length) {
    const model = models.find((m) => m.key === currentModel);
    const accepts = new Set(model?.inputs || ["image", "video", "file"]);
    const need = { image: "image", video: "video", pdf: "file" };
    const blocked = [...new Set(pendingImages.filter((p) => !accepts.has(need[p.kind])).map((p) => p.kind === "pdf" ? "PDFs" : p.kind + "s"))];
    if (blocked.length) {
      const alt = models.find((m) => blocked.every((b) => (m.inputs || []).includes(need[b === "PDFs" ? "pdf" : b.slice(0, -1)])));
      uploadNotice(`${model?.name || "This model"} can't read ${blocked.join(" or ")}.${alt ? ` Switch to ${alt.name} to send them.` : ""}`);
      return;
    }
  }
  // capture uploads + @attachments before clearing
  const imgs = retryRequest ? retryRequest.pendingImages.map((image) => ({ ...image })) : [...pendingImages];
  const sentMedia = imgs.map((i) => ({ kind: i.kind, url: i.dataUrl, name: i.name }));
  const attachList = retryRequest ? retryRequest.attachments.map((file) => ({ ...file })) : [...attachedFiles];
  // resolve @tokens typed manually (never picked from the popup) into attachments
  for (const tok of retryRequest ? [] : extractMentionTokens(text)) {
    if (attachList.some((f) => f.path === tok)) continue;
    const p = resolveMentionToPath(tok);
    if (p && !attachList.some((f) => f.path === p) && attachList.length < MAX_ATTACHED) {
      let content = tabContent(p);
      if (content == null && workspace && workspace.files.get(p)?.content != null) {
        content = workspace.files.get(p).content;
      }
      if (content != null) attachList.push({ path: p, content });
    }
  }
  if (!retryRequest) {
    els.input.value = "";
    clearPendingImages();
    clearAttachedFiles();
  }
  hideMentionPopup();
  autoSizeInput();
  let userContent;
  if (hasImages) {
    const parts = [];
    if (text) parts.push({ type: "text", text });
    for (const im of imgs) {
      if (im.kind === "video") parts.push({ type: "video_url", video_url: { url: im.dataUrl } });
      else if (im.kind === "pdf") parts.push({ type: "file", file: { filename: im.name, file_data: im.dataUrl } });
      else parts.push({ type: "image_url", image_url: { url: im.dataUrl } });
    }
    userContent = parts;
  } else {
    userContent = text;
  }
  const historyLength = chatHistory.length;
  lastSubmittedRequest = retryRequest || {
    text,
    pendingImages: imgs.map((image) => ({ ...image })),
    attachments: attachList.map((file) => ({ ...file })),
    historyLength,
  };
  if (retryRequest) lastSubmittedRequest.historyLength = historyLength;
  chatHistory.push({ role: "user", content: userContent, ...(attachList.length ? { attachments: attachList } : {}) });
  addMsg("user", text, { media: sentMedia, attachments: attachList, chatIndex: chatHistory.length - 1 });
  // meteor_projects: create on first message for this folder
  if (currentUser) {
    try {
      const pid = await ensureProjectForCurrentMessage(text || (sentMedia.length ? `[${sentMedia[0].kind}]` : ""));
      if (pid) await persistChat();
    } catch(e){ console.warn("ensureProject", e); }
  }
  const reasoningLabel = currentReasoningEffort ? ` · ${effortLabel(currentReasoningEffort)}` : "";
  const { wrap: assistantWrap, body } = addMsg("assistant", "", { label: currentModel + reasoningLabel, chatIndex: chatHistory.length });
  // reasoning container (hidden until first reasoning delta)
  const reasoningBox = document.createElement("div");
  reasoningBox.className = "reasoning hidden";
  const reasoningHead = document.createElement("button");
  reasoningHead.className = "reasoning-head";
  reasoningHead.innerHTML = `<span class="reasoning-caret" style="display:inline-flex">${ICONS.chevronDown}</span><span class="reasoning-title">Thinking</span><span class="reasoning-effort">${esc(effortLabel(currentReasoningEffort))}</span><span class="reasoning-status">thinking…</span>`;
  const reasoningBody = document.createElement("div");
  reasoningBody.className = "reasoning-body";
  reasoningBody.textContent = "";
  reasoningBox.append(reasoningHead, reasoningBody);
  let reasoningExpanded = true;
  let reasoningAcc = "";
  let reasoningStart = Date.now();
  reasoningHead.addEventListener("click", () => {
    reasoningExpanded = !reasoningExpanded;
    reasoningBody.classList.toggle("collapsed", !reasoningExpanded);
    const caret = reasoningHead.querySelector(".reasoning-caret");
    if (caret) caret.innerHTML = reasoningExpanded ? ICONS.chevronDown : ICONS.chevronRight;
  });
  body.append(reasoningBox);
  const liveFilesDiv = document.createElement("div");
  liveFilesDiv.className = "live-files";
  body.append(liveFilesDiv);
  // split body into text + tools so streaming doesn't clobber tool blocks
  const textDiv = document.createElement("div");
  textDiv.className = "msg-text-stream";
  const toolsDiv = document.createElement("div");
  toolsDiv.className = "msg-tools";
  body.append(textDiv, toolsDiv);
  // watchdog state — guarantees the UI can never stay busy/frozen forever
  let lastActivity = Date.now();
  const bump = () => { lastActivity = Date.now(); };
  let activityWatch = null;
  const failStream = (msg) => {
    if (activityWatch) { clearInterval(activityWatch); activityWatch = null; }
    textDiv.textContent = msg;
    body.parentElement.classList.add("error");
    if (reasoningAcc) {
      const statusEl = reasoningHead.querySelector(".reasoning-status");
      if (statusEl) statusEl.textContent = "error";
    }
    if (msg && msg.includes("Quota exceeded")) {
      refreshQuotaStatus();
    }
    streamStopped = true;
    activeStop = null;
    setBusy(false);
    setTaskPhase("failed", msg || "Task failed. Review the message and retry.");
  };
  let acc = "";
  function stripWritesForDisplay(s){
    // hide ```write: blocks from chat text — file cards show them instead
    return s.replace(/```write:\s*[^\n]*\n[\s\S]*?(?:\n```|$)/g, (m)=>{
      // keep prose before/after, remove the whole fence
      // if incomplete (no closing), still remove from start to end
      return "";
    }).replace(/\n{3,}/g, "\n\n").trim();
  }
  function refreshLiveFiles(){
    const edits = extractEditsLive(acc);
    liveFilesDiv.innerHTML = "";
    if (!edits.length) { liveFilesDiv.style.display = "none"; return; }
    liveFilesDiv.style.display = "";
    for (const ed of edits) {
      const card = buildLiveFileCard(ed);
      liveFilesDiv.append(card);
    }
  }
  const toolBlocks = new Map();
  const toolCommands = new Map();
  const turnChanges = new Map();
  const testRuns = [];
  const pendingApprovalIds = new Set();
  let pendingApprovals = 0;
  const onToolCallUI = (call) => {
    bump();
    const id = call.id || call.tool || call.name || `${Date.now()}`;
    const tool = call.tool || call.name || "unknown";
    let args = {};
    try { args = call.parsedArgs ?? JSON.parse(call.arguments || "{}"); } catch {}
    if (tool === "run_command") toolCommands.set(id, String(args.command || args.cmd || "").trim());
    taskToolCount++;
    if (call.server === "workspace" && ["edit_file", "apply_patch", "move_file"].includes(tool)) {
      setTaskPhase("editing", `Applying workspace changes · ${tool}`);
    } else if (tool === "run_command") {
      const command = String(args.command || args.cmd || "");
      setTaskPhase(isTestCommand(command) ? "testing" : "editing", isTestCommand(command) ? `Running verification · ${command}` : `Running command · ${command}`);
    } else {
      setTaskPhase("planning", `Using ${call.server || "tool"} · ${tool}`);
    }
    if (toolBlocks.has(id)) return;
    const block = buildMcpToolBlock({ id, server: call.server || "mcp", tool, name: call.name || `${call.server}__${call.tool}`, arguments: call.arguments || "{}", parsedArgs: call.parsedArgs });
    toolBlocks.set(id, block);
    toolsDiv.append(block);
    els.messages.scrollTop = els.messages.scrollHeight;
  };
  const onToolApprovalUI = (req) => {
    bump();
    pendingApprovals++;
    pendingApprovalIds.add(req.approvalId);
    phaseBeforeApproval = taskPhase === "waiting" ? phaseBeforeApproval : taskPhase;
    setTaskPhase("waiting", `Review shell command in ${req.cwd || "."}`);
    const block = toolBlocks.get(req.toolCallId) || [...toolBlocks.values()].slice(-1)[0];
    const card = document.createElement("div");
    card.className = "tool-approval";
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", "Shell command approval");
    const label = document.createElement("div");
    label.className = "tool-approval-label";
    label.textContent = `Approve shell command${req.cwd && req.cwd !== "." ? ` in ${req.cwd}` : ""}?`;
    const cmdPre = document.createElement("pre");
    cmdPre.className = "tool-approval-cmd";
    cmdPre.textContent = `$ ${req.command || ""}`;
    const approvalMeta = document.createElement("p");
    approvalMeta.className = "tool-approval-meta";
    approvalMeta.textContent = `Working directory: ${req.cwd || "."}. Review the full command before allowing it. This can change files or trigger external side effects.`;
    const actions = document.createElement("div");
    actions.className = "tool-approval-actions";
    const mkBtn = (text, decision, cls) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `tool-approval-btn ${cls}`;
      b.textContent = text;
      b.addEventListener("click", () => {
        if (card.dataset.decided) return;
        card.dataset.decided = decision;
        pendingApprovals = Math.max(0, pendingApprovals - 1);
        pendingApprovalIds.delete(req.approvalId);
        bump();
        actions.innerHTML = `<span class="tool-approval-state ${decision}">${decision === "deny" ? "Denied" : decision === "allow-session" ? "Allowed for session" : "Allowed"}</span>`;
        if (pendingApprovals === 0) {
          if (decision === "deny") setTaskPhase(phaseBeforeApproval, "Command denied; continuing without it");
          else setTaskPhase(toolCommands.get(req.toolCallId) && isTestCommand(toolCommands.get(req.toolCallId)) ? "testing" : phaseBeforeApproval, decision === "deny" ? "Continuing" : "Command approved; waiting for result");
        }
        window.meteorAPI.approveTool(req.approvalId, decision);
      });
      return b;
    };
    actions.append(
      mkBtn("Allow once", "allow", "primary"),
      mkBtn("Allow in session", "allow-session", "secondary"),
      mkBtn("Deny", "deny", "danger"),
    );
    card.append(label, cmdPre, approvalMeta, actions);
    if (block) {
      const bodyEl = block.querySelector(".tool-body");
      const headEl = block.querySelector(".tool-row-head");
      if (bodyEl) {
        bodyEl.classList.remove("hidden");
        bodyEl.prepend(card);
      } else {
        block.append(card);
      }
      block.classList.add("open");
      if (headEl) headEl.setAttribute("aria-expanded", "true");
    } else {
      toolsDiv.append(card);
    }
    els.messages.scrollTop = els.messages.scrollHeight;
  };
  const onToolResultUI = (res) => {
    bump();
    const b = toolBlocks.get(res.id) || [...toolBlocks.values()].slice(-1)[0];
    if (b) updateMcpToolResult(b, res.result, !!res.isError, res.structured);
    if (!res.isError && res.structured && res.structured.kind !== "git_status") {
      recordTurnCheckpointChanges(res.structured, turnChanges);
    }
    const command = toolCommands.get(res.id) || (res.structured && typeof res.structured === "object" ? String(res.structured.command || "") : "");
    if (res.tool === "run_command" && command && isTestCommand(command)) {
      const structured = res.structured && typeof res.structured === "object" ? res.structured : {};
      const ok = !res.isError && structured.ok !== false && structured.timedOut !== true && (structured.exitCode === undefined || structured.exitCode === null || structured.exitCode === 0);
      testRuns.push({ command, ok });
      taskTestCount = testRuns.length;
    }
    taskChangeCount = turnChanges.size;
    setTaskPhase(res.isError ? taskPhase : buildMode === "plan" ? "planning" : "editing", res.isError ? `Tool reported an error · ${res.tool || "tool"}` : `${turnChanges.size} file${turnChanges.size === 1 ? "" : "s"} changed · ${testRuns.length} verification check${testRuns.length === 1 ? "" : "s"}`);
    // also log to terminal history for context
    pushTerminalLog(`${res.server || "mcp"}:${res.tool || ""}`, typeof res.result === "string" ? res.result : JSON.stringify(res.result), res.isError ? 1 : 0);
  };
  let streamStopped = false;
  let stopStream = () => {};
  const pendingApprovalIdsForCleanup = pendingApprovalIds;
  setBusy(true);
  setTaskPhase("planning", buildMode === "plan" ? "Planning without changing workspace files" : "Understanding the task and planning next steps");
  taskStartedAt = Date.now();
  taskToolCount = 0;
  taskChangeCount = 0;
  taskTestCount = 0;
  stopStream = window.meteorAPI.stream(
    { modelKey: currentModel, reasoningEffort: currentReasoningEffort, mode: buildMode, messages: [{ role: "system", content: buildSystemMessage() }, ...chatHistory.map((m, i, all) => expandMessageForApi(m, i === all.length - 1))] },
    {
      onChunk: (delta) => {
        if (streamStopped) return;
        bump();
        acc += delta;
        refreshLiveFiles();
        const display = stripWritesForDisplay(acc);
        if (display) {
          let renderSrc = display;
          const fences = (renderSrc.match(/```/g) || []).length;
          if (fences % 2 === 1) renderSrc += "\n```";
          textDiv.innerHTML = mdLite(renderSrc) + `<span class="cursor-blink">▌</span>`;
        } else textDiv.innerHTML = `<span class="cursor-blink">▌</span>`;
        els.messages.scrollTop = els.messages.scrollHeight;
      },
      onReasoning: (delta) => {
        if (streamStopped) return;
        bump();
        if (!delta) return;
        if (reasoningBox.classList.contains("hidden")) {
          reasoningBox.classList.remove("hidden");
          reasoningBox.classList.add("thinking");
          reasoningStart = Date.now();
        }
        reasoningAcc += delta;
        // stream as monospace, preserve whitespace
        reasoningBody.textContent = reasoningAcc;
        reasoningBody.scrollTop = reasoningBody.scrollHeight;
        const statusEl = reasoningHead.querySelector(".reasoning-status");
        if (statusEl) statusEl.textContent = `thinking… ${((Date.now() - reasoningStart) / 1000).toFixed(0)}s`;
        els.messages.scrollTop = els.messages.scrollHeight;
      },
      onToolCall: (call) => { if (!streamStopped) onToolCallUI(call); },
      onToolResult: (result) => { if (!streamStopped) onToolResultUI(result); },
      onToolApproval: (request) => { if (!streamStopped) onToolApprovalUI(request); },
      onToolInfo: (info) => {
        bump();
        if (info && info.count) {
          const pill = document.createElement("div");
          pill.className = "tool-info";
          pill.textContent = `${info.count} plugin tool${info.count === 1 ? "" : "s"} available`;
          pill.title = (info.tools || []).map((t) => `${t.server}.${t.name}`).join(", ");
          toolsDiv.append(pill);
        }
      },
      onToolDelta: (delta) => {
        bump();
        // optional streaming of tool args — ignore for now, tool_call will come as complete
      },
      onDone: async (data) => {
        if (streamStopped) return;
        if (activityWatch) { clearInterval(activityWatch); activityWatch = null; }
        bump();
        // finalize reasoning
        if (data && data.reasoning && !reasoningAcc) {
          reasoningAcc = data.reasoning;
          if (reasoningAcc) {
            reasoningBox.classList.remove("hidden");
            reasoningBody.textContent = reasoningAcc;
          }
        }
        if (reasoningAcc) {
          const elapsed = ((Date.now() - reasoningStart) / 1000).toFixed(1);
          const statusEl = reasoningHead.querySelector(".reasoning-status");
          if (statusEl) statusEl.textContent = `thought for ${elapsed}s`;
          reasoningBox.classList.remove("thinking");
          // auto-collapse after completion if text exists
          if (acc) {
            reasoningExpanded = false;
            reasoningBody.classList.add("collapsed");
            const caret = reasoningHead.querySelector(".reasoning-caret");
            if (caret) caret.innerHTML = ICONS.chevronRight;
          }
          reasoningHead.title = "Click to toggle reasoning";
        } else {
          reasoningBox.classList.add("hidden");
        }
        // hide live files before final render — final compact cards will replace them
        liveFilesDiv.style.display = "none";
        const displayFinal = stripWritesForDisplay(acc);
        textDiv.innerHTML = displayFinal ? mdLite(displayFinal) : "";
        // if no tool calls, render normal edits/execs
        // if tool calls happened, keep them visible and also render edits
        const finalText = data && data.text !== undefined ? data.text : acc;
        if (finalText !== acc) { acc = finalText; const d2 = stripWritesForDisplay(acc); textDiv.innerHTML = d2 ? mdLite(d2) : ""; }
        // preserve reasoning box after renderAssistantFinal (which clears body)
        const savedReasoningBox = reasoningAcc ? reasoningBox : null;
        await renderAssistantFinal(body, acc);
        if (savedReasoningBox) body.prepend(savedReasoningBox);
        // re-append toolsDiv after renderAssistantFinal cleared body — re-add tools
        if (toolsDiv.childNodes.length) body.append(toolsDiv);
        const checkpointBar = buildTurnCheckpointBar(turnChanges, testRuns);
        body.append(checkpointBar);
        taskChangeCount = turnChanges.size;
        taskTestCount = testRuns.length;
        chatHistory.push({ role: "assistant", content: acc });
        if (chatHistory.length > 80) chatHistory.splice(0, chatHistory.length - 80);
        // persist to meteor_projects
        if (currentProjectId) {
          const meta = await persistChat();
          try { await window.meteorAPI.projects.update(currentProjectId, { last_message: acc.slice(0,200) || text.slice(0,200), preview: acc.slice(0,120) }); } catch {}
          // name the chat after the first exchange
          if (meta && chatHistory.length === 2) {
            const pid = currentProjectId;
            window.meteorAPI.chats.generateTitle(pid, meta.id, text, acc).then((renamed)=>{
              if (!renamed?.id) return;
              chatsCache.set(pid, (chatsCache.get(pid) || []).map((c) => c.id === renamed.id ? renamed : c));
              renderProjects();
            }).catch(e=> console.warn("title generation", e?.message || String(e)));
          }
        }
        streamStopped = true;
        activeStop = null;
        setBusy(false);
        const passed = testRuns.filter((t) => t.ok).length;
        const failed = testRuns.length - passed;
        setTaskPhase("done", `${turnChanges.size} file${turnChanges.size === 1 ? "" : "s"} changed · ${passed} verification check${passed === 1 ? "" : "s"} passed · ${failed} failed`);
        updateTaskControls();
        refreshGitStatus();
        if (data?.quota) refreshQuotaStatus(data.quota);
        else refreshQuotaStatus();
        els.messages.scrollTop = els.messages.scrollHeight;
      },
      onError: (msg) => {
        if (!streamStopped) failStream(msg);
      },
    },
  );
  activeStop = () => {
    if (streamStopped) return;
    streamStopped = true;
    if (activityWatch) { clearInterval(activityWatch); activityWatch = null; }
    for (const approvalId of pendingApprovalIdsForCleanup) {
      try { window.meteorAPI.approveTool(approvalId, "deny"); } catch {}
    }
    pendingApprovalIdsForCleanup.clear();
    pendingApprovals = 0;
    try { stopStream(); } catch {}
    activeStop = null;
    setBusy(false);
    setTaskPhase("stopped", "Stopped — no new steps will run; a command already running may finish");
  };
  // watchdog: if the main process goes silent (hung stream/tool), unfreeze the UI
  activityWatch = setInterval(() => {
    if (streamStopped) return;
    if (pendingApprovals > 0) {
      bump();
      return;
    }
    if (Date.now() - lastActivity > 90000) {
      const w = activityWatch; activityWatch = null;
      if (w) clearInterval(w);
      try { stopStream(); } catch {}
      failStream("No response for 90s — the request stalled (possibly a plugin tool or server hung). Send a new message to retry.");
    }
  }, 5000);
}

document.getElementById("task-stop")?.addEventListener("click", stopActiveStream);
document.getElementById("task-retry")?.addEventListener("click", retryLastTask);
document.getElementById("task-review")?.addEventListener("click", reviewLatestDiff);
document.getElementById("task-revert")?.addEventListener("click", revertLatestTurn);
window.addEventListener("meteor:retry-last-task", () => retryLastPrompt());
setTaskPhase("idle", "Start a task to see progress and verification");

function autoSizeInput() {
  els.input.style.height = "auto";
  els.input.style.height = Math.min(140, els.input.scrollHeight) + "px";
}

function bindDivider() {
  if (!els.divider || !els.divider.addEventListener) return;
  // divider now is horizontal between center and dock — resize dock height
  let dragging = false;
  let startY = 0;
  let startH = 0;
  const dockMain = $("#main");
  els.divider.addEventListener("pointerdown", (e) => {
    if (!dockMain) return;
    dragging = true;
    startY = e.clientY;
    startH = dockMain.getBoundingClientRect().height;
    els.divider.setPointerCapture(e.pointerId);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  });
  window.addEventListener("pointermove", (e) => {
    if (!dragging || !dockMain) return;
    const dy = e.clientY - startY;
    const next = Math.min(window.innerHeight * 0.7, Math.max(180, startH - dy));
    const mainBody = document.getElementById("main-body");
    if (mainBody) mainBody.style.minHeight = next + "px";
    const termPane = document.getElementById("terminal-pane");
    if (dockMain) dockMain.style.minHeight = next + 40 + "px";
  });
  window.addEventListener("pointerup", () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  });
  // also support sidebar width drag via z-sidebar edge
  const sidebar = document.getElementById("z-sidebar");
  if (sidebar) {
    let sdrag = false, sx = 0, sw = 0;
    sidebar.addEventListener("pointerdown", (e) => {
      if (e.offsetX < sidebar.clientWidth - 8) return;
      sdrag = true; sx = e.clientX; sw = sidebar.getBoundingClientRect().width;
      document.body.style.cursor = "col-resize";
    });
    window.addEventListener("pointermove", (e) => {
      if (!sdrag) return;
      const dx = e.clientX - sx;
      const nw = Math.min(420, Math.max(240, sw + dx));
      sidebar.style.width = nw + "px";
    });
    window.addEventListener("pointerup", () => { sdrag = false; document.body.style.cursor=""; });
  }
}

let termHist = [];
let termHistIdx = -1;
let termBusy = false;
let termCwd = "";
let currentTermId = null;

function termStripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function termAppend(type, text) {
  const out = document.getElementById("term-output");
  if (!out) return;
  const div = document.createElement("div");
  div.className = `term-line ${type}`;
  div.textContent = text;
  out.append(div);
  out.scrollTop = out.scrollHeight;
}

function termAppendPrompt(cmd) {
  const out = document.getElementById("term-output");
  if (!out) return;
  const div = document.createElement("div");
  div.className = "term-line prompt";
  const base = termCwd ? termCwd.split("/").pop() || termCwd : "MeteorCLI";
  div.innerHTML = `<span class="p-host">${esc(base)}</span> <span style="color:var(--dim)">%</span> ${esc(cmd)}`;
  out.append(div);
  out.scrollTop = out.scrollHeight;
}

async function termUpdatePrompt() {
  try {
    termCwd = await window.meteorAPI.termGetCwd();
  } catch {}
  const el = document.getElementById("term-prompt");
  if (el) {
    const base = termCwd ? termCwd.split("/").pop() || termCwd : "~";
    el.textContent = `${base} % `;
  }
}

async function termExec(cmd) {
  if (termBusy) return;
  if (!termVisible) setTerminalVisible(true);
  termHist.push(cmd);
  termHistIdx = termHist.length;
  termAppendPrompt(cmd);
  termBusy = true;
  const input = document.getElementById("term-input");
  if (input) input.disabled = true;
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  currentTermId = id;
  let buf = "";
  let full = "";
  const flush = () => {
    if (buf) {
      termAppend("out", termStripAnsi(buf));
      buf = "";
    }
  };
  const offData = window.meteorAPI.termOnData(id, (chunk) => {
    full += chunk;
    buf += chunk;
    if (buf.includes("\n") || buf.length > 200) flush();
  });
  const offExit = window.meteorAPI.termOnExit(id, async (code) => {
    flush();
    pushTerminalLog(cmd, full, code);
    if (code !== 0) termAppend("err", `exit ${code}`);
    offData(); offExit(); offClear();
    termBusy = false;
    currentTermId = null;
    if (input) input.disabled = false;
    await termUpdatePrompt();
    input?.focus();
  });
  const offClear = window.meteorAPI.termOnClear(id, () => {
    const out = document.getElementById("term-output");
    if (out) out.innerHTML = "";
  });
  try {
    await window.meteorAPI.termExec(id, cmd);
  } catch (e) {
    const msg = String(e);
    termAppend("err", msg);
    pushTerminalLog(cmd, msg, 1);
    offData(); offExit(); offClear();
    termBusy = false;
    currentTermId = null;
    if (input) input.disabled = false;
  }
}

function initTerminal() {
  const input = document.getElementById("term-input");
  const out = document.getElementById("term-output");
  if (!input || !out) return;
  termUpdatePrompt();
  window.meteorAPI.termGetInfo().then((info) => {
    if (info?.cwd) termCwd = info.cwd;
    termUpdatePrompt();
    const base = termCwd ? termCwd.split("/").pop() : "MeteorCLI";
    if (!out.childNodes.length) {
      termAppend("out", `${info?.user || "user"}@${info?.host || "host"} ${base} % — type a command, Enter to run, Ctrl+C to kill`);
    }
  });
  input.addEventListener("keydown", async (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const cmd = input.value;
      input.value = "";
      if (!cmd.trim()) { termAppendPrompt(""); await termUpdatePrompt(); return; }
      await termExec(cmd);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (termHist.length && termHistIdx > 0) {
        termHistIdx--;
        input.value = termHist[termHistIdx] || "";
        setTimeout(() => input.setSelectionRange(input.value.length, input.value.length), 0);
      }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (termHistIdx < termHist.length - 1) {
        termHistIdx++;
        input.value = termHist[termHistIdx] || "";
      } else {
        termHistIdx = termHist.length;
        input.value = "";
      }
    } else if (e.key === "c" && (e.ctrlKey || e.metaKey)) {
      if (termBusy && currentTermId) {
        e.preventDefault();
        try { await window.meteorAPI.termKill(currentTermId); } catch {}
        termAppend("err", "^C");
        termBusy = false;
        currentTermId = null;
        input.disabled = false;
        termUpdatePrompt();
      }
    }
  });
  out.addEventListener("click", () => input.focus());
}

let termVisible = localStorage.getItem("meteor:termVisible") !== "false";
function setTerminalVisible(v, opts = {}) {
  termVisible = !!v;
  localStorage.setItem("meteor:termVisible", String(termVisible));
  const pane = document.getElementById("terminal-pane");
  const divider = document.getElementById("divider");
  const dock = document.getElementById("dock");
  const btn = document.getElementById("term-toggle");
  const btnDock = document.getElementById("term-toggle-dock");
  if (pane) pane.classList.toggle("hidden", !termVisible);
  if (divider) { divider.style.display = (!termVisible && !editorVisible) ? "none" : ""; divider.classList.toggle("hidden", !termVisible && !editorVisible); }
  if (dock) { dock.classList.toggle("term-collapsed", !termVisible); updateDockHidden(); }
  if (btn) { btn.classList.toggle("active", termVisible); btn.innerHTML = ICONS.terminal; btn.title = termVisible ? "Hide terminal (⌘J)" : "Show terminal (⌘J)"; }
  if (btnDock) {
    btnDock.classList.toggle("active", termVisible);
    btnDock.innerHTML = termVisible
      ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9l3 3-3 3"/><path d="M12 15h5"/></svg> Terminal`
      : `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9l3 3-3 3"/></svg> Show terminal`;
  }
  if (termVisible && !opts.silent) {
    const inp = document.getElementById("term-input");
    setTimeout(() => inp?.focus(), 30);
    const out = document.getElementById("term-output");
    if (out) out.scrollTop = out.scrollHeight;
  }
}
function toggleTerminal(){ setTerminalVisible(!termVisible); }

let sidebarVisible = localStorage.getItem("meteor:sidebarVisible") !== "false";
function setSidebarVisible(v){
  sidebarVisible = !!v;
  try { localStorage.setItem("meteor:sidebarVisible", String(sidebarVisible)); } catch {}
  document.body.classList.toggle("sidebar-collapsed", !sidebarVisible);
  const btn = document.getElementById("sidebar-toggle");
  if (btn) {
    const label = sidebarVisible ? "Hide sidebar (⌘B)" : "Show sidebar (⌘B)";
    btn.title = label;
    btn.setAttribute("aria-label", label.replace(/ \(.*\)$/, ""));
    btn.setAttribute("aria-expanded", String(sidebarVisible));
  }
}
function toggleSidebar(){ setSidebarVisible(!sidebarVisible); }

// Account menu (click your name): quota left, settings, sign out, version.
function initProfileMenu(){
  const btn = document.getElementById("profile-btn");
  const menu = document.getElementById("profile-menu");
  if (!btn || !menu) return;
  const setOpen = (open) => {
    menu.classList.toggle("hidden", !open);
    btn.setAttribute("aria-expanded", String(open));
    if (open) refreshQuotaStatus();
  };
  btn.addEventListener("click", (e) => { e.stopPropagation(); setOpen(menu.classList.contains("hidden")); });
  document.addEventListener("click", (e) => { if (!menu.classList.contains("hidden") && !menu.contains(e.target) && !btn.contains(e.target)) setOpen(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !menu.classList.contains("hidden")) { setOpen(false); btn.focus(); } });
  document.getElementById("pm-settings")?.addEventListener("click", () => { setOpen(false); document.getElementById("settings-btn")?.click(); });
  document.getElementById("pm-extensions")?.addEventListener("click", () => { setOpen(false); document.getElementById("btn-extensions")?.click(); });
  document.getElementById("auth-logout")?.addEventListener("click", () => setOpen(false));
}

let editorVisible = localStorage.getItem("meteor:editorVisible") !== "false";
function updateDockHidden(){
  const dock = document.getElementById("dock");
  if (!dock) return;
  const bothHidden = !termVisible && !editorVisible;
  dock.classList.toggle("dock-hidden", bothHidden);
  const divider = document.getElementById("divider");
  if (divider) divider.classList.toggle("hidden", bothHidden);
}
function setEditorVisible(v, opts = {}) {
  editorVisible = !!v;
  localStorage.setItem("meteor:editorVisible", String(editorVisible));
  const pane = document.getElementById("editor-pane");
  const mainBody = document.getElementById("main-body");
  const dock = document.getElementById("dock");
  const btn = document.getElementById("editor-toggle");
  const btnDock = document.getElementById("editor-toggle-dock");
  if (pane) pane.classList.toggle("hidden", !editorVisible);
  if (mainBody) mainBody.classList.toggle("editor-collapsed", !editorVisible);
  if (dock) { dock.classList.toggle("editor-collapsed", !editorVisible); updateDockHidden(); }
  // when editor is hidden but terminal visible, terminal gets full height
  const termPane = document.getElementById("terminal-pane");
  if (termPane && termVisible) {
    if (!editorVisible) termPane.style.height = "320px";
    else termPane.style.height = "";
  }
  if (btn) { btn.classList.toggle("active", editorVisible); btn.innerHTML = ICONS.editor; btn.title = editorVisible ? "Hide editor (⌘E)" : "Show editor (⌘E)"; }
  if (btnDock) {
    btnDock.classList.toggle("active", editorVisible);
    btnDock.innerHTML = editorVisible
      ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg> Editor`
      : `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg> Show editor`;
  }
  if (editorVisible && !opts.silent) {
    setTimeout(() => { updateHighlight(); updateGutter(); }, 30);
  }
}
function toggleEditor(){ setEditorVisible(!editorVisible); }

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("meteor:theme", theme);
  const btn = document.getElementById("theme-toggle");
  if (btn) { btn.innerHTML = ICONS.theme; btn.title = theme === "light" ? "Dark mode" : "Light mode"; }
}

/* ───────────────── MCP / Settings ───────────────── */

let mcpServers = {};
let mcpStatuses = {};
let mcpEditing = null;
let mcpJsonDirty = false;

function mcpCountLabel() {
  const n = Object.keys(mcpServers).length;
  return `${n} plugin${n === 1 ? "" : "s"}`;
}

function mcpIsHttpType(t) {
  return t === "sse" || t === "http" || t === "streamable-http";
}

function parseMcpArgs(raw) {
  const s = raw.trim();
  if (!s) return [];
  if (s.startsWith("[") ) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr) && arr.every((x) => typeof x === "string")) return arr;
    } catch {}
  }
  return s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
}

function parseKeyValueLines(raw, sep = "=") {
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const idx = t.indexOf(sep);
    if (idx === -1) continue;
    const k = t.slice(0, idx).trim();
    const v = t.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function stringifyEnv(env) {
  if (!env || typeof env !== "object") return "";
  return Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n");
}

function stringifyHeaders(headers) {
  if (!headers || typeof headers !== "object") return "";
  return Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\n");
}

function parseHeadersLines(raw) {
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    // support "Key: value" or "Key=value"
    let idx = t.indexOf(":");
    let sepLen = 1;
    if (idx === -1) { idx = t.indexOf("="); sepLen = 1; }
    else sepLen = 1;
    if (idx === -1) continue;
    const k = t.slice(0, idx).trim();
    const v = t.slice(idx + sepLen).trim();
    if (k) out[k] = v;
  }
  return out;
}

function buildConfigFromForm() {
  const name = document.getElementById("mcp-name").value.trim();
  const type = document.getElementById("mcp-type").value;
  const command = document.getElementById("mcp-command").value.trim();
  const argsRaw = document.getElementById("mcp-args").value;
  const url = document.getElementById("mcp-url").value.trim();
  const envRaw = document.getElementById("mcp-env").value;
  const headersRaw = document.getElementById("mcp-headers").value;
  const cwd = document.getElementById("mcp-cwd").value.trim();
  const disabled = document.getElementById("mcp-disabled").checked;
  if (!name) throw new Error("Name is required");
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Name must match [a-zA-Z0-9_-]+');
  const cfg = { type };
  if (mcpIsHttpType(type)) {
    if (!url) throw new Error("URL is required for sse/http type");
    try { new URL(url); } catch { throw new Error("URL is not valid"); }
    cfg.url = url;
  } else {
    if (!command) throw new Error("Command is required for stdio type");
    cfg.command = command;
    const args = parseMcpArgs(argsRaw);
    if (args.length) cfg.args = args;
  }
  const env = parseKeyValueLines(envRaw, "=");
  if (Object.keys(env).length) cfg.env = env;
  const headers = parseHeadersLines(headersRaw);
  if (Object.keys(headers).length) cfg.headers = headers;
  if (cwd) cfg.cwd = cwd;
  if (disabled) cfg.disabled = true;
  // For stdio also allow url? keep optional
  if (!mcpIsHttpType(type) && url) cfg.url = url;
  if (mcpIsHttpType(type) && command) cfg.command = command;
  return { name, config: cfg };
}

function fillForm(name, cfg) {
  document.getElementById("mcp-name").value = name || "";
  // lock name when editing
  document.getElementById("mcp-name").disabled = !!mcpEditing;
  document.getElementById("mcp-type").value = cfg?.type || (cfg?.url ? "sse" : "stdio");
  document.getElementById("mcp-command").value = cfg?.command || "";
  const args = cfg?.args;
  document.getElementById("mcp-args").value = Array.isArray(args) ? args.join("\n") : (args || "");
  document.getElementById("mcp-url").value = cfg?.url || "";
  document.getElementById("mcp-env").value = stringifyEnv(cfg?.env);
  document.getElementById("mcp-headers").value = stringifyHeaders(cfg?.headers);
  document.getElementById("mcp-cwd").value = cfg?.cwd || "";
  document.getElementById("mcp-disabled").checked = !!cfg?.disabled;
  syncFormType();
}

function syncFormType() {
  const type = document.getElementById("mcp-type").value;
  const isHttp = mcpIsHttpType(type);
  document.getElementById("mcp-field-url").classList.toggle("hidden", !isHttp);
  document.getElementById("mcp-field-command").classList.toggle("hidden", isHttp && false); // keep command visible for http as optional
  // Make url required visual: add * if http
  const urlLabel = document.querySelector("#mcp-field-url span");
  if (urlLabel) urlLabel.innerHTML = isHttp ? "URL <em>*</em>" : "URL";
}

function openSettings(tab = "servers") {
  const overlay = document.getElementById("settings-overlay");
  if (!overlay) return;
  overlay.classList.remove("hidden");
  overlay.setAttribute("aria-hidden", "false");
  switchSettingsTab(tab);
  loadMcp();
  document.body.style.overflow = "hidden";
}

function closeSettings() {
  const overlay = document.getElementById("settings-overlay");
  if (!overlay) return;
  overlay.classList.add("hidden");
  overlay.setAttribute("aria-hidden", "true");
  document.body.style.overflow = "";
  hideMcpForm();
}

function switchSettingsTab(tab) {
  document.querySelectorAll(".settings-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  document.getElementById("settings-tab-servers")?.classList.toggle("hidden", tab !== "servers");
  document.getElementById("settings-tab-json")?.classList.toggle("hidden", tab !== "json");
  if (tab === "json") syncJsonEditor();
}

async function loadMcp() {
  try {
    if (!window.meteorAPI?.mcp?.get) throw new Error("MCP API not available — rebuild app (npm run build) and restart Electron");
    const res = await window.meteorAPI.mcp.get();
    mcpServers = res.servers || {};
    mcpStatuses = {};
    if (res.withStatus) {
      for (const [k, v] of Object.entries(res.withStatus)) {
        mcpStatuses[k] = v.status || { state: "disconnected", at: 0 };
      }
    }
    // fill missing statuses
    for (const k of Object.keys(mcpServers)) if (!mcpStatuses[k]) mcpStatuses[k] = { state: "disconnected", at: 0 };
    renderMcpList();
    updateMcpCount();
    syncJsonEditorIfPristine();
  } catch (err) {
    const el = document.getElementById("mcp-status");
    if (el) { el.textContent = err instanceof Error ? err.message : String(err); el.className = "mcp-inline-status err"; }
  }
}

function updateMcpCount() {
  const el = document.getElementById("mcp-count");
  if (el) el.textContent = mcpCountLabel();
}

function renderMcpList() {
  const list = document.getElementById("mcp-list");
  const empty = document.getElementById("mcp-empty");
  if (!list) return;
  list.innerHTML = "";
  const showDisabled = document.getElementById("mcp-show-disabled")?.checked ?? true;
  const names = Object.keys(mcpServers).sort((a, b) => a.localeCompare(b));
  const visible = names.filter((n) => showDisabled || !mcpServers[n]?.disabled);
  if (empty) empty.classList.toggle("hidden", visible.length !== 0);
  if (visible.length === 0 && names.length !== 0) {
    const note = document.createElement("div");
    note.className = "mcp-empty";
    note.style.padding = "12px";
    note.innerHTML = `<span style="color:var(--dim)">All ${names.length} plugin(s) are disabled — toggle filter to show.</span>`;
    list.append(note);
    return;
  }
  for (const name of visible) {
    const cfg = mcpServers[name];
    const status = mcpStatuses[name] || { state: "disconnected" };
    const card = document.createElement("div");
    card.className = "mcp-card" + (cfg.disabled ? " disabled" : "");
    const typeLabel = cfg.type || (cfg.url ? "sse" : "stdio");
    const typeCls = typeLabel === "stdio" ? "type-stdio" : typeLabel === "sse" ? "type-sse" : "type-http";
    const dotState = status.state === "connected" ? "connected" : status.state === "error" ? "error" : status.state === "connecting" ? "connecting" : "disconnected";
    const cmdPreview = cfg.command ? `${esc(cfg.command)} ${(cfg.args || []).map(esc).join(" ")}`.trim() : "";
    const statusText = status.state === "connected" ? "connected ✓" : status.state === "error" ? "error" : status.state === "connecting" ? "connecting…" : cfg.disabled ? "disabled" : "disconnected";
    card.innerHTML = `
      <div class="mcp-card-head">
        <div class="mcp-card-name">${esc(name)} <small class="${typeCls}">${esc(typeLabel)}</small> ${cfg.disabled ? '<small style="color:var(--dim2)">disabled</small>' : ""}</div>
        <div class="mcp-card-actions">
          <span class="mcp-dot ${dotState}"></span>
          <span class="mcp-card-status ${dotState}">${statusText}</span>
          <button class="btn-connect" data-act="connect" style="padding:4px 10px;font-size:11px">${status.state === "connected" ? "Reconnect" : "Connect"}</button>
          <button data-act="edit" title="Edit">edit</button>
          <button data-act="dup" title="Duplicate">dup</button>
        </div>
      </div>
      <div class="mcp-card-body">
        ${cfg.command ? `<div class="row"><b>cmd</b><code>${esc(cmdPreview) || esc(cfg.command)}</code></div>` : ""}
        ${cfg.url ? `<div class="row"><b>url</b><code>${esc(cfg.url)}</code></div>` : ""}
        ${cfg.cwd ? `<div class="row"><b>cwd</b><code>${esc(cfg.cwd)}</code></div>` : ""}
        ${cfg.env ? `<div class="row"><b>env</b><code>${esc(Object.keys(cfg.env).join(", "))}</code></div>` : ""}
        ${cfg.headers ? `<div class="row"><b>hdr</b><code>${esc(Object.keys(cfg.headers).join(", "))}</code></div>` : ""}
        ${status.error ? `<div class="mcp-card-err">${esc(status.error)}</div>` : ""}
      </div>
    `;
    const btnConnect = card.querySelector('[data-act="connect"]');
    const btnEdit = card.querySelector('[data-act="edit"]');
    const btnDup = card.querySelector('[data-act="dup"]');
    if (btnConnect) btnConnect.addEventListener("click", () => connectMcp(name, btnConnect));
    if (btnEdit) btnEdit.addEventListener("click", () => showMcpForm(name));
    if (btnDup) btnDup.addEventListener("click", () => duplicateMcp(name));
    list.append(card);
  }
}

async function connectMcp(name, btn) {
  const orig = btn ? btn.textContent : "";
  const status = mcpStatuses[name] || { state: "disconnected" };
  if (btn) { btn.textContent = "connecting…"; btn.disabled = true; }
  mcpStatuses[name] = { state: "connecting", at: Date.now() };
  renderMcpList();
  const inline = document.getElementById("mcp-status");
  if (inline) { inline.textContent = `connecting ${name}…`; inline.className = "mcp-inline-status"; }
  try {
    await window.meteorAPI.mcp.test(name);
    mcpStatuses[name] = { state: "connected", at: Date.now() };
    if (inline) { inline.textContent = `✓ ${name} connected`; inline.className = "mcp-inline-status ok"; }
    addMsg("system", `✓ Plugin ${name} connected`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    mcpStatuses[name] = { state: "error", error: msg, at: Date.now() };
    if (inline) { inline.textContent = `✗ ${name}: ${msg}`; inline.className = "mcp-inline-status err"; }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig || "Connect"; }
    renderMcpList();
  }
}

function showMcpForm(name) {
  const form = document.getElementById("mcp-form");
  const title = document.getElementById("mcp-form-title");
  const delBtn = document.getElementById("mcp-form-delete");
  if (!form) return;
  mcpEditing = name || null;
  if (name && mcpServers[name]) {
    fillForm(name, mcpServers[name]);
    if (title) title.textContent = `Edit ${name}`;
    if (delBtn) delBtn.classList.remove("hidden");
  } else {
    fillForm("", null);
    if (title) title.textContent = "New plugin";
    if (delBtn) delBtn.classList.add("hidden");
    if (name) document.getElementById("mcp-name").value = name;
  }
  form.classList.remove("hidden");
  document.getElementById("mcp-name")?.focus();
  document.getElementById("mcp-form-error").textContent = "";
  form.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function hideMcpForm() {
  const form = document.getElementById("mcp-form");
  if (form) form.classList.add("hidden");
  mcpEditing = null;
  const err = document.getElementById("mcp-form-error");
  if (err) err.textContent = "";
}

function duplicateMcp(name) {
  const cfg = mcpServers[name];
  if (!cfg) return;
  const base = `${name}-copy`;
  let dupName = base;
  let i = 2;
  while (mcpServers[dupName]) { dupName = `${base}-${i++}`; }
  showMcpForm(dupName);
  fillForm(dupName, cfg);
}

async function saveFromForm(e) {
  if (e) e.preventDefault();
  const errEl = document.getElementById("mcp-form-error");
  const btn = document.getElementById("mcp-form-save");
  let parsed;
  try {
    parsed = buildConfigFromForm();
  } catch (err) {
    if (errEl) errEl.textContent = err instanceof Error ? err.message : String(err);
    return;
  }
  const wasEditing = mcpEditing;
  // If renaming, need to delete old key
  const next = { ...mcpServers };
  if (wasEditing && wasEditing !== parsed.name) {
    delete next[wasEditing];
  }
  next[parsed.name] = parsed.config;
  if (btn) { btn.textContent = "saving…"; btn.disabled = true; }
  if (errEl) errEl.textContent = "";
  try {
    const res = await window.meteorAPI.mcp.save(next);
    mcpServers = res.servers || next;
    mcpStatuses[parsed.name] = mcpStatuses[parsed.name] || mcpStatuses[wasEditing] || { state: "disconnected", at: 0 };
    if (wasEditing && wasEditing !== parsed.name) delete mcpStatuses[wasEditing];
    renderMcpList();
    updateMcpCount();
    syncJsonEditor();
    hideMcpForm();
    const inline = document.getElementById("mcp-status");
    if (inline) { inline.textContent = `✓ saved ${parsed.name}`; inline.className = "mcp-inline-status ok"; setTimeout(() => { if (inline.textContent.startsWith("✓ saved")) inline.textContent = ""; }, 2200); }
  } catch (err) {
    if (errEl) errEl.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    if (btn) { btn.textContent = "Save plugin"; btn.disabled = false; }
  }
}

async function deleteCurrentMcp() {
  if (!mcpEditing) return;
  if (!(await window.confirmDialog({
    title: "Delete plugin?",
    message: `Remove “${mcpEditing}” and its saved configuration? This cannot be undone.`,
    preview: mcpEditing,
    confirmLabel: "Delete plugin",
    danger: true,
  }))) return;
  const errEl = document.getElementById("mcp-form-error");
  const next = { ...mcpServers };
  delete next[mcpEditing];
  try {
    const res = await window.meteorAPI.mcp.save(next);
    mcpServers = res.servers || next;
    delete mcpStatuses[mcpEditing];
    renderMcpList();
    updateMcpCount();
    syncJsonEditor();
    hideMcpForm();
  } catch (err) {
    if (errEl) errEl.textContent = err instanceof Error ? err.message : String(err);
  }
}

function syncJsonEditor() {
  const editor = document.getElementById("mcp-json-editor");
  if (!editor) return;
  const payload = Object.keys(mcpServers).length === 0 ? '{\n  "mcpServers": {}\n}' : JSON.stringify({ mcpServers }, null, 2);
  editor.value = payload;
  mcpJsonDirty = false;
  const ok = document.getElementById("mcp-json-ok");
  const err = document.getElementById("mcp-json-error");
  if (ok) ok.classList.add("hidden");
  if (err) err.textContent = "";
}

function syncJsonEditorIfPristine() {
  const editor = document.getElementById("mcp-json-editor");
  if (!editor) return;
  if (mcpJsonDirty) return;
  syncJsonEditor();
}

async function handleJsonValidate() {
  const editor = document.getElementById("mcp-json-editor");
  const errEl = document.getElementById("mcp-json-error");
  const okEl = document.getElementById("mcp-json-ok");
  if (!editor) return;
  const text = editor.value.trim();
  if (!text) {
    if (errEl) errEl.textContent = "JSON is empty";
    if (okEl) okEl.classList.add("hidden");
    return;
  }
  try {
    const res = await window.meteorAPI.mcp.validate(text);
    if (!res.ok) {
      if (errEl) errEl.textContent = res.error;
      if (okEl) okEl.classList.add("hidden");
      return;
    }
    if (errEl) errEl.textContent = "";
    if (okEl) { okEl.textContent = `✓ valid — ${res.count} server${res.count === 1 ? "" : "s"}`; okEl.classList.remove("hidden"); }
  } catch (err) {
    if (errEl) errEl.textContent = err instanceof Error ? err.message : String(err);
    if (okEl) okEl.classList.add("hidden");
  }
}

async function handleJsonSaveConnect() {
  const editor = document.getElementById("mcp-json-editor");
  const errEl = document.getElementById("mcp-json-error");
  const okEl = document.getElementById("mcp-json-ok");
  const btn = document.getElementById("mcp-json-connect");
  if (!editor) return;
  const text = editor.value.trim();
  if (btn) { btn.textContent = "saving…"; btn.disabled = true; }
  if (errEl) errEl.textContent = "";
  if (okEl) okEl.classList.add("hidden");
  try {
    const res = await window.meteorAPI.mcp.saveJson(text);
    mcpServers = res.servers || {};
    mcpStatuses = {};
    for (const k of Object.keys(mcpServers)) mcpStatuses[k] = { state: "disconnected", at: 0 };
    renderMcpList();
    updateMcpCount();
    mcpJsonDirty = false;
    if (okEl) { okEl.textContent = `✓ saved ${Object.keys(mcpServers).length} server(s)`; okEl.classList.remove("hidden"); }
    if (errEl) errEl.textContent = "";
    // auto-test each server sequentially
    const names = Object.keys(mcpServers);
    for (const name of names) {
      if (mcpServers[name]?.disabled) continue;
      try {
        await window.meteorAPI.mcp.test(name);
        mcpStatuses[name] = { state: "connected", at: Date.now() };
      } catch (err) {
        mcpStatuses[name] = { state: "error", error: err instanceof Error ? err.message : String(err), at: Date.now() };
      }
      renderMcpList();
    }
    // switch to servers tab to show results
    switchSettingsTab("servers");
  } catch (err) {
    if (errEl) errEl.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    if (btn) { btn.textContent = "Save & Connect"; btn.disabled = false; }
  }
}

let _mcpSettingsBound = false;
function initMcpSettings() {
  if (_mcpSettingsBound) return;
  _mcpSettingsBound = true;
  // expose for debugging / inline onclick fallback
  window.__openSettings = openSettings;
  window.__closeSettings = closeSettings;
  console.log("[mcp] initMcpSettings binding");
  document.getElementById("settings-btn")?.addEventListener("click", () => {
    console.log("[mcp] settings-btn clicked");
    openSettings("servers");
  });
  document.getElementById("settings-close")?.addEventListener("click", closeSettings);
  document.getElementById("settings-backdrop")?.addEventListener("click", closeSettings);
  document.querySelectorAll(".settings-tab").forEach((b) => b.addEventListener("click", () => switchSettingsTab(b.dataset.tab)));
  document.getElementById("mcp-add-btn")?.addEventListener("click", () => showMcpForm(null));
  document.getElementById("mcp-refresh-btn")?.addEventListener("click", () => loadMcp());
  document.getElementById("mcp-show-disabled")?.addEventListener("change", renderMcpList);
  document.getElementById("mcp-form")?.addEventListener("submit", saveFromForm);
  document.getElementById("mcp-form-cancel")?.addEventListener("click", hideMcpForm);
  document.getElementById("mcp-form-delete")?.addEventListener("click", deleteCurrentMcp);
  document.getElementById("mcp-type")?.addEventListener("change", syncFormType);
  document.getElementById("mcp-json-editor")?.addEventListener("input", () => {
    mcpJsonDirty = true;
    const errEl = document.getElementById("mcp-json-error");
    const okEl = document.getElementById("mcp-json-ok");
    if (errEl) errEl.textContent = "";
    if (okEl) okEl.classList.add("hidden");
  });
  document.getElementById("mcp-json-validate")?.addEventListener("click", handleJsonValidate);
  document.getElementById("mcp-json-connect")?.addEventListener("click", handleJsonSaveConnect);
  document.getElementById("mcp-json-format")?.addEventListener("click", () => {
    const ed = document.getElementById("mcp-json-editor");
    if (!ed) return;
    try {
      const parsed = JSON.parse(ed.value);
      ed.value = JSON.stringify(parsed, null, 2);
      mcpJsonDirty = true;
    } catch (err) {
      const errEl = document.getElementById("mcp-json-error");
      if (errEl) errEl.textContent = err instanceof Error ? err.message : String(err);
    }
  });
  document.getElementById("mcp-json-copy")?.addEventListener("click", async () => {
    const ed = document.getElementById("mcp-json-editor");
    if (!ed) return;
    try { await navigator.clipboard.writeText(ed.value); const el = document.getElementById("mcp-json-ok"); if (el) { el.textContent = "✓ copied"; el.classList.remove("hidden"); setTimeout(() => el.classList.add("hidden"), 1500); } } catch {}
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const overlay = document.getElementById("settings-overlay");
      if (overlay && !overlay.classList.contains("hidden")) { e.preventDefault(); closeSettings(); }
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === ",") {
      e.preventDefault();
      const overlay = document.getElementById("settings-overlay");
      if (overlay?.classList.contains("hidden")) openSettings("servers"); else closeSettings();
    }
  });
}

/* ─────────────── Auth (Supabase) ─────────────── */
let currentUser = null;
let authMode = "signin";
let emailVisible = false;
let fullEmailCache = "";

function setAuthMode(mode){
  authMode = mode === "signup" ? "signup" : "signin";
  document.querySelectorAll(".auth-tab").forEach(b=> b.classList.toggle("active", b.dataset.mode===authMode));
  const confirmWrap = document.getElementById("auth-confirm-wrap");
  if (confirmWrap) confirmWrap.classList.toggle("hidden", authMode==="signin");
  const submit = document.getElementById("auth-submit");
  if (submit) submit.textContent = authMode==="signin" ? "Sign in" : "Create account";
  const hint = document.getElementById("auth-switch-hint");
  if (hint) hint.innerHTML = authMode==="signin" ? 'No account? <a href="#" id="auth-switch">Create one</a>' : 'Have an account? <a href="#" id="auth-switch">Sign in</a>';
  const sw = document.getElementById("auth-switch");
  if (sw) sw.addEventListener("click", (e)=>{ e.preventDefault(); setAuthMode(authMode==="signin"?"signup":"signin"); });
  const errEl = document.getElementById("auth-error");
  const okEl = document.getElementById("auth-ok");
  if (errEl){ errEl.textContent=""; errEl.classList.add("hidden"); }
  if (okEl){ okEl.textContent=""; okEl.classList.add("hidden"); }
}
function showAuthOverlay(){
  const ov = document.getElementById("auth-overlay");
  const app = document.getElementById("app");
  if (ov){ ov.classList.remove("hidden"); ov.setAttribute("aria-hidden","false"); }
  if (app) app.classList.add("auth-locked");
  document.body.style.overflow="hidden";
}
function hideAuthOverlay(){
  const ov = document.getElementById("auth-overlay");
  const app = document.getElementById("app");
  if (ov){ ov.classList.add("hidden"); ov.setAttribute("aria-hidden","true"); }
  if (app) app.classList.remove("auth-locked");
  document.body.style.overflow="";
}
function updateAuthUserUI(user){
  currentUser = user;
  const nameEl = document.getElementById("auth-user-name");
  const emailEl = document.getElementById("auth-user-email");
  const av = document.getElementById("auth-avatar");
  const avImg = document.getElementById("auth-avatar-img");
  const avFallback = document.getElementById("auth-avatar-fallback");
  const logoutBtn = document.getElementById("auth-logout");
  const toggleBtn = document.getElementById("toggle-email");
  if (user && user.email){
    fullEmailCache = user.email;
    emailVisible = false;
    const meta = user.user_metadata || {};
    const metaName = meta.full_name || meta.fullName || meta.name || null;
    const initialName = metaName || user.email.split("@")[0];
    if (nameEl) nameEl.textContent = initialName;
    if (emailEl) { emailEl.textContent = "••••••••"; emailEl.title = "Click eye to show email"; emailEl.dataset.full = user.email; }
    if (toggleBtn) { toggleBtn.style.display = ""; toggleBtn.title = "Show email"; const open = toggleBtn.querySelector(".eye-open"); const closed = toggleBtn.querySelector(".eye-closed"); if (open) open.classList.remove("hidden"); if (closed) closed.classList.add("hidden"); }
    if (avFallback) avFallback.textContent = (initialName[0] || user.email[0] || "•").toUpperCase();
    if (av) av.classList.remove("has-img");
    if (avImg) { avImg.classList.add("hidden"); avImg.removeAttribute("src"); }
    if (logoutBtn) logoutBtn.classList.remove("hidden");
    // fetch avatar_url + full_name from profiles
    (async ()=>{
      try{
        if (!window.meteorAPI?.profile?.get) return;
        const res = await window.meteorAPI.profile.get();
        const url = res?.avatarUrl;
        const profName = res?.fullName;
        if (profName && nameEl) nameEl.textContent = profName;
        else if (metaName && nameEl) nameEl.textContent = metaName;
        if (profName && avFallback) avFallback.textContent = profName[0].toUpperCase();
        if (url && avImg && av) {
          // bust cache with timestamp to ensure fresh load after CSP fix
          avImg.src = url + (url.includes("?") ? "&" : "?") + "t=" + Date.now();
          avImg.classList.remove("hidden");
          av.classList.add("has-img");
          avImg.onerror = ()=> { avImg.classList.add("hidden"); av.classList.remove("has-img"); console.warn("avatar load failed", url); };
          avImg.onload = ()=> console.log("avatar loaded", url);
        }
      } catch {}
    })();
  } else {
    fullEmailCache = "";
    emailVisible = false;
    if (nameEl) nameEl.textContent = "Not signed in";
    if (emailEl) { emailEl.textContent = "••••••••"; emailEl.title = ""; emailEl.removeAttribute("data-full"); }
    if (toggleBtn) toggleBtn.style.display = "none";
    if (avFallback) avFallback.textContent = "•";
    if (av) av.classList.remove("has-img");
    if (avImg) { avImg.classList.add("hidden"); avImg.removeAttribute("src"); }
    if (logoutBtn) logoutBtn.classList.add("hidden");
  }
}
function toggleEmailVisibility(){
  const emailEl = document.getElementById("auth-user-email");
  const toggleBtn = document.getElementById("toggle-email");
  if (!emailEl || !fullEmailCache) return;
  emailVisible = !emailVisible;
  if (emailVisible){
    emailEl.textContent = fullEmailCache;
    emailEl.title = "Click eye to hide email";
    if (toggleBtn){ toggleBtn.title = "Hide email"; const open = toggleBtn.querySelector(".eye-open"); const closed = toggleBtn.querySelector(".eye-closed"); if (open) open.classList.add("hidden"); if (closed) closed.classList.remove("hidden"); }
  } else {
    emailEl.textContent = "••••••••";
    emailEl.title = "Click eye to show email";
    if (toggleBtn){ toggleBtn.title = "Show email"; const open = toggleBtn.querySelector(".eye-open"); const closed = toggleBtn.querySelector(".eye-closed"); if (open) open.classList.remove("hidden"); if (closed) closed.classList.add("hidden"); }
  }
}
async function refreshQuotaStatus(status) {
  try {
    if (!status && window.meteorAPI?.quota?.getStatus) {
      status = await window.meteorAPI.quota.getStatus();
    }
    if (!status) return;
    const tierEl = document.getElementById("quota-tier-label");
    const resetEl = document.getElementById("quota-reset-label");
    const barEl = document.getElementById("quota-bar");
    const usageEl = document.getElementById("quota-usage-text");
    const percentEl = document.getElementById("quota-percent-text");
    const container = document.getElementById("sb-quota");

    if (!tierEl || !barEl || !usageEl) return;

    if (usageEl) usageEl.textContent = `${status.used} / ${status.limit}`;
    tierEl.style.color = "";
    if (!status.isFreeTier) {
      tierEl.textContent = "Your API key";
      if (percentEl) percentEl.textContent = "No limit";
      barEl.style.width = "100%";
      barEl.style.background = "var(--y-positive)";
      if (resetEl) resetEl.textContent = "Requests use your own key";
      if (container) container.title = "";
      return;
    }

    // Show what's left of the 5-hour window, not raw token counts
    const left = Math.max(0, Math.min(100, Math.round(100 - status.percentUsed)));
    tierEl.textContent = "5-hour limit";
    if (percentEl) percentEl.textContent = status.isExceeded ? "Limit reached" : `${left}% left`;
    barEl.style.width = `${status.isExceeded ? 0 : left}%`;
    barEl.style.background = status.isExceeded || left <= 5 ? "var(--y-negative)" : left <= 15 ? "var(--y-warning)" : "var(--y-blue)";
    if (resetEl) resetEl.textContent = `Resets in ${status.timeRemainingFormatted}`;
    if (container) container.title = "";
  } catch (e) {
    console.warn("refreshQuotaStatus error:", e);
  }
}

async function checkAuth(){
  try{
    if (!window.meteorAPI?.auth?.getSession) { hideAuthOverlay(); return; }
    const res = await window.meteorAPI.auth.getSession();
    const badge = document.getElementById("auth-supabase-badge");
    const hint = document.getElementById("auth-mode-hint");
    if (badge){
      if (res.isConfigured) { badge.textContent = "Supabase live ✓"; badge.style.background="rgba(46,192,113,.12)"; badge.style.borderColor="rgba(46,192,113,.22)"; badge.style.color="var(--green)"; badge.classList.remove("hidden"); }
      else if (res.isMock) { badge.textContent = "Local mock auth"; badge.style.background="rgba(245,158,11,.12)"; badge.style.borderColor="rgba(245,158,11,.22)"; badge.style.color="#f59e0b"; badge.classList.remove("hidden"); }
      else badge.classList.add("hidden");
    }
    if (hint){
      if (res.isMock && !res.isConfigured) hint.textContent = "Supabase not configured — using local mock (set SUPABASE_URL & SUPABASE_ANON_KEY for real auth).";
      else if (res.isConfigured) hint.textContent = "Supabase authentication active.";
      else hint.textContent = "";
      hint.className = res.isMock ? "auth-hint is-mock" : "auth-hint is-live";
    }
    if (res.isAuthenticated && res.user){
      updateAuthUserUI(res.user);
      hideAuthOverlay();
      // load projects for this user
      try { await refreshProjects(); } catch {}
      if (currentProjectId) {
        const exists = projectsCache.find(p=>p.id===currentProjectId);
        if (!exists) { currentProjectId = null; localStorage.removeItem("meteor:currentProjectId"); renderProjects(); }
      }
    } else {
      updateAuthUserUI(null);
      projectsCache = [];
      renderProjects();
      showAuthOverlay();
      setAuthMode("signin");
    }
  } catch(e){
    console.error("checkAuth", e);
    showAuthOverlay();
  }
}
function initAuth(){
  const form = document.getElementById("auth-form");
  const emailEl = document.getElementById("auth-email");
  const pwEl = document.getElementById("auth-password");
  const confirmEl = document.getElementById("auth-confirm");
  const errEl = document.getElementById("auth-error");
  const okEl = document.getElementById("auth-ok");
  const submitBtn = document.getElementById("auth-submit");
  document.querySelectorAll(".auth-tab").forEach(b=>{
    b.addEventListener("click", ()=> setAuthMode(b.dataset.mode || "signin"));
  });
  document.getElementById("auth-switch")?.addEventListener("click", (e)=>{ e.preventDefault(); setAuthMode(authMode==="signin"?"signup":"signin"); });
  // delegate for dynamically recreated switch link
  document.getElementById("auth-switch-hint")?.addEventListener("click", (e)=>{
    const t = e.target;
    if (t && t.id==="auth-switch"){ e.preventDefault(); setAuthMode(authMode==="signin"?"signup":"signin"); }
  });
  document.getElementById("toggle-email")?.addEventListener("click", (e)=>{ e.preventDefault(); toggleEmailVisibility(); });
  document.getElementById("auth-user-email")?.addEventListener("click", ()=>{ if (currentUser) toggleEmailVisibility(); });
  document.getElementById("auth-logout")?.addEventListener("click", async ()=>{
    try{ await window.meteorAPI.auth.signOut(); } catch{}
    await checkAuth();
    addMsg("system", "Signed out — please sign in again to use Meteor.");
  });
  if (form){
    form.addEventListener("submit", async (e)=>{
      e.preventDefault();
      const email = (emailEl?.value || "").trim();
      const pw = pwEl?.value || "";
      const confirm = confirmEl?.value || "";
      if (!email || !pw){ if(errEl){ errEl.textContent="Email and password required"; errEl.classList.remove("hidden"); } return; }
      if (authMode==="signup" && pw !== confirm){ if(errEl){ errEl.textContent="Passwords do not match"; errEl.classList.remove("hidden"); } return; }
      if (errEl) { errEl.textContent=""; errEl.classList.add("hidden"); }
      if (okEl) { okEl.textContent=""; okEl.classList.add("hidden"); }
      if (submitBtn){ submitBtn.disabled=true; submitBtn.textContent= authMode==="signin" ? "Signing in…" : "Creating…"; }
      try{
        const api = window.meteorAPI.auth;
        const res = authMode==="signin" ? await api.signIn(email, pw) : await api.signUp(email, pw);
        if (okEl){
          if (authMode==="signup" && !res.session) {
            okEl.textContent = "Account created — check your email to confirm, then sign in.";
          } else {
            okEl.textContent = authMode==="signin" ? "Signed in ✓" : "Account created ✓";
          }
          okEl.classList.remove("hidden");
        }
        // re-check session
        await checkAuth();
        if (currentUser) addMsg("system", `Signed in as ${res.user?.email || email}`);
        else if (authMode==="signup" && !res.session) {
          // confirmation required — switch to signin tab for next step
          setAuthMode("signin");
          if (errEl){ errEl.textContent = "Confirmation email sent (or confirmation required) — please confirm your email then sign in. If you see 'Error sending confirmation email' in Supabase, disable 'Confirm email' in Dashboard > Authentication > Providers > Email."; errEl.classList.remove("hidden"); }
        }
      } catch(err){
        const msg = err instanceof Error ? err.message : String(err);
        if (errEl){ errEl.textContent = msg; errEl.classList.remove("hidden"); }
      } finally {
        if (submitBtn){ submitBtn.disabled=false; submitBtn.textContent= authMode==="signin" ? "Sign in" : "Create account"; }
      }
    });
  }
  // close overlay click outside? not allowed — must sign in
  document.getElementById("auth-backdrop")?.addEventListener("click", (e)=> e.preventDefault());
}

let chatContextTarget = null;
function showChatContextMenu(x, y, target){
  const menu = document.getElementById("chat-context-menu");
  if (!menu) return;
  chatContextTarget = target;
  const delBtn = menu.querySelector('[data-action="delete"]');
  if (delBtn){
    if (target.type==="message") delBtn.innerHTML = `${ICONS.trash} Delete message`;
    else if (target.type==="history") delBtn.innerHTML = `${ICONS.trash} Delete chat`;
    else delBtn.innerHTML = `${ICONS.trash} Delete project`;
  }
  menu.style.left = x + "px";
  menu.style.top = y + "px";
  menu.classList.remove("hidden");
  // clamp to viewport
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 8) + "px";
  if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 8) + "px";
}
function hideChatContextMenu(){
  const menu = document.getElementById("chat-context-menu");
  if (menu) menu.classList.add("hidden");
  chatContextTarget = null;
}
function initChatContextMenu(){
  const menu = document.getElementById("chat-context-menu");
  if (!menu) return;
  // sidebar: right click on project history row -> delete chat
  document.addEventListener("contextmenu", (e)=>{
    const hist = e.target.closest && e.target.closest(".sb-history-row");
    const projRow = e.target.closest && e.target.closest(".proj-row");
    const msg = e.target.closest && e.target.closest(".msg");
    if (hist){
      e.preventDefault();
      showChatContextMenu(e.clientX, e.clientY, {type:"history", projectId: hist.dataset.projectId, chatId: hist.dataset.chatId, element: hist});
      return;
    }
    if (projRow && !hist){
      e.preventDefault();
      showChatContextMenu(e.clientX, e.clientY, {type:"project", projectId: projRow.dataset.projectId, element: projRow});
      return;
    }
    if (msg){
      // only allow delete for user/assistant msgs that are in chatHistory
      const isUser = msg.classList.contains("user") || msg.classList.contains("assistant");
      if (!isUser) return;
      e.preventDefault();
      // find index via dataset or position
      let idx = -1;
      if (msg.dataset.chatIndex !== undefined && msg.dataset.chatIndex !== ""){
        idx = parseInt(msg.dataset.chatIndex, 10);
      } else {
        // fallback: find by order among .msg that have chatIndex
        const all = Array.from(document.querySelectorAll("#messages .msg"));
        idx = all.indexOf(msg);
        // map to chatHistory index by counting only user/assistant
        // we store chatHistory order same as DOM order for those
        // simpler: use DOM index among chatHistory-linked msgs
      }
      showChatContextMenu(e.clientX, e.clientY, {type:"message", element: msg, index: idx, role: msg.classList.contains("user") ? "user" : "assistant"});
      return;
    }
  });
  document.addEventListener("click", (e)=>{
    const menuEl = document.getElementById("chat-context-menu");
    if (menuEl && !menuEl.contains(e.target)) hideChatContextMenu();
  });
  document.addEventListener("keydown", (e)=>{ if (e.key==="Escape") hideChatContextMenu(); });
  window.addEventListener("blur", hideChatContextMenu);
  // menu actions
  menu.addEventListener("click", async (e)=>{
    const btn = e.target.closest("button");
    if (!btn) return;
    const action = btn.dataset.action;
    const target = chatContextTarget;
    hideChatContextMenu();
    if (!target) return;
    if (action==="copy"){
      try{
        const text = target.type==="message" ? target.element.querySelector(".msg-body")?.innerText || target.element.textContent : target.element.textContent;
        await navigator.clipboard.writeText(text || "");
      }catch{}
      return;
    }
    if (action==="delete"){
      if (target.type==="message"){
        // delete single message from history and DOM
        const idxAttr = target.element.dataset.chatIndex;
        let idx = idxAttr !== undefined && idxAttr !== "" ? parseInt(idxAttr,10) : -1;
        if (idx >=0 && idx < chatHistory.length){
          if (!(await window.confirmDialog({ title: "Delete message?", message: "This message will be removed from this chat.", confirmLabel: "Delete message", danger: true }))) return;
          chatHistory.splice(idx, 1);
          target.element.remove();
          // re-index remaining
          document.querySelectorAll("#messages .msg[data-chat-index]").forEach((el, i)=>{
            // need to remap? simpler: rebuild indices
          });
          // update indices
          let cIdx = 0;
          document.querySelectorAll("#messages .msg").forEach(el=>{
            if (el.classList.contains("user") || el.classList.contains("assistant")){
              el.dataset.chatIndex = String(cIdx);
              cIdx++;
            }
          });
          // persist
          if (currentProjectId && currentChatId){
            try{ await window.meteorAPI.chats.save(currentProjectId, currentChatId, chatHistory); }catch{}
          }
          updateCenterVisibility();
        } else {
          // fallback: just remove DOM
          if (await window.confirmDialog({ title: "Delete message?", message: "This message will be removed from the view.", confirmLabel: "Delete message", danger: true })) target.element.remove();
        }
      } else if (target.type==="history" || target.type==="project"){
        const pid = target.projectId;
        if (!pid) return;
        if (target.type==="history"){
          if (!target.chatId || !(await window.confirmDialog({ title: "Delete chat?", message: "This chat and its messages cannot be recovered.", confirmLabel: "Delete chat", danger: true }))) return;
          try{
            await window.meteorAPI.chats.delete(pid, target.chatId);
            chatsCache.set(pid, (chatsCache.get(pid) || []).filter((c) => c.id !== target.chatId));
            if (currentProjectId===pid && currentChatId===target.chatId){
              setCurrentChat(pid, null);
              chatHistory = [];
              els.messages.innerHTML = "";
              updateCenterVisibility();
            }
            renderProjects();
          }catch(err){ addMsg("system", String(err)); }
        } else if (target.type==="project"){
          if (!(await window.confirmDialog({ title: "Delete project?", message: "This project, its chats, and associated app data cannot be recovered. Workspace files are not deleted.", confirmLabel: "Delete project", danger: true }))) return;
          try{ await window.meteorAPI.projects.delete(pid); }catch(err){ addMsg("system", String(err)); return; }
          chatsCache.delete(pid);
          if (currentProjectId===pid){ setCurrentChat(null, null); chatHistory=[]; els.messages.innerHTML=""; updateCenterVisibility(); }
          await refreshProjects();
        }
      }
    }
  });
}

let updateStatus = null;
async function refreshUpdateBanner(force=false){
  try{
    if (!window.meteorAPI?.updater?.check) return;
    const status = await window.meteorAPI.updater.check(force);
    updateStatus = status;
    const banner = document.getElementById("update-banner");
    const versionEl = document.getElementById("update-version");
    const footerVer = document.getElementById("update-footer-version");
    const footerStatus = document.getElementById("update-footer-status");
    if (footerVer && status) footerVer.textContent = `v${status.currentVersion}`;
    if (footerStatus && status){
      if (status.error) footerStatus.textContent = "check failed";
      else if (status.hasUpdate) footerStatus.textContent = `update → ${status.latestVersion}`;
      else footerStatus.textContent = "up to date";
      footerStatus.title = status.hasUpdate ? `Update ${status.currentVersion} → ${status.latestVersion}` : `Latest ${status.latestVersion} — checked just now`;
    }
    if (!banner || !status) return;
    const dismissed = localStorage.getItem("meteor:updateDismissed");
    const recentlyDismissed = dismissed && (Date.now() - parseInt(dismissed,10) < 1000*60*60*24);
    const shouldShow = status.hasUpdate && (!recentlyDismissed || force);
    if (shouldShow){
      if (versionEl) versionEl.textContent = `${status.currentVersion} → ${status.latestVersion}`;
      const textEl = document.getElementById("update-text");
      if (textEl && status.changelog) textEl.title = status.changelog.slice(0, 300);
      banner.classList.remove("hidden");
      if (force && recentlyDismissed){ try{ localStorage.removeItem("meteor:updateDismissed"); }catch{} }
    } else {
      banner.classList.add("hidden");
      if (force && status && status.error){
        banner.innerHTML = `<span style="display:inline-flex;align-items:center;gap:8px;color:var(--red)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg> Couldn't check for updates — ${esc(status.error).slice(0,120)}</span><span class="spacer"></span><button id="update-banner-retry" class="ub-secondary">Retry</button>`;
        banner.classList.remove("hidden");
        setTimeout(()=> document.getElementById("update-banner-retry")?.addEventListener("click", async ()=>{ const b=document.getElementById("update-banner-retry"); if(b){b.textContent="Checking…";b.disabled=true;} await refreshUpdateBanner(true); }), 0);
      } else if (force && status && !status.hasUpdate){
        banner.innerHTML = `<span style="display:inline-flex;align-items:center;gap:8px;color:var(--dim)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg> You are up to date — v${status.currentVersion} (latest ${status.latestVersion})</span><span class="spacer"></span><button id="update-banner-ok" class="ub-secondary">OK</button>`;
        banner.classList.remove("hidden");
        setTimeout(()=> document.getElementById("update-banner-ok")?.addEventListener("click", ()=> banner.classList.add("hidden")), 0);
        setTimeout(()=> banner.classList.add("hidden"), 4000);
      }
    }
  } catch(e){ console.warn("updater check", e); const fs=document.getElementById("update-footer-status"); if(fs) fs.textContent="error"; }
}
function initUpdater(){
  const banner = document.getElementById("update-banner");
  const viewBtn = document.getElementById("update-view");
  const installBtn = document.getElementById("update-install");
  const dismissBtn = document.getElementById("update-dismiss");
  const checkBtn = document.getElementById("check-update-btn");
  if (!banner) return;
  viewBtn?.addEventListener("click", async ()=>{ try{ await window.meteorAPI.updater.openRepo(); }catch{} });
  dismissBtn?.addEventListener("click", ()=>{ banner.classList.add("hidden"); try{ localStorage.setItem("meteor:updateDismissed", Date.now().toString()); }catch{} });
  installBtn?.addEventListener("click", async ()=>{
    installBtn.textContent = "Updating…";
    installBtn.disabled = true;
    try{
      const res = await window.meteorAPI.updater.install();
      if (res?.needsRestart){
        banner.innerHTML = `<span style="color:var(--green);display:inline-flex;align-items:center;gap:6px"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg> ${esc(res.output || "Updated — restart to apply")}</span><span class="spacer"></span><button id="update-restart-btn" class="btn-primary">Restart now</button>`;
        document.getElementById("update-restart-btn")?.addEventListener("click", async ()=>{ try{ await window.meteorAPI.updater.restart(); }catch{ location.reload(); } });
      } else if (res?.method === "auto-exe"){
        banner.innerHTML = `<span style="color:var(--green);display:inline-flex;align-items:center;gap:6px">Installing update… app will close</span>`;
      } else if (res?.fallbackOpened){
        banner.innerHTML = `<span>Auto-update failed (${esc(res.error || "").slice(0,80)}) — opened GitHub releases</span><span class="spacer"></span><button id="update-dismiss2" class="ub-secondary">Dismiss</button>`;
        document.getElementById("update-dismiss2")?.addEventListener("click", ()=> banner.classList.add("hidden"));
      } else {
        viewBtn?.click();
      }
    } catch(e){
      installBtn.textContent = "Update";
      installBtn.disabled = false;
      addMsg("system", "Update failed: " + (e instanceof Error ? e.message : String(e)));
    }
  });
  checkBtn?.addEventListener("click", async ()=>{
    const orig = checkBtn.textContent;
    checkBtn.textContent = "Checking…";
    checkBtn.disabled = true;
    await refreshUpdateBanner(true);
    checkBtn.textContent = orig;
    checkBtn.disabled = false;
  });
  // footer version click re-opens the changelog for the running version
  document.getElementById("update-footer-version")?.addEventListener("click", () => showChangelogForCurrent());
  refreshUpdateBanner(false);
  setInterval(()=> refreshUpdateBanner(false), 1000*60*30);
}

// ── Changelog: shows once per app version after each update ──
function showChangelog(log) {
  const ov = document.getElementById("changelog-overlay");
  if (!ov || !log) return;
  document.getElementById("changelog-title").textContent = log.title || `What's new in v${log.version}`;
  document.getElementById("changelog-sub").textContent =
    `${log.tag || ("v" + log.version)}${log.date ? " · " + new Date(log.date).toLocaleDateString() : ""}`;
  document.getElementById("changelog-body").innerHTML =
    log.notes ? mdLite(log.notes.slice(0, 8000)) : "<p>No notes for this release.</p>";
  const close = () => {
    ov.classList.add("hidden");
    ov.setAttribute("aria-hidden", "true");
    try { localStorage.setItem("meteor:changelogSeen", log.version); } catch {}
  };
  document.getElementById("changelog-ok").onclick = close;
  document.getElementById("changelog-close").onclick = close;
  document.getElementById("changelog-backdrop").onclick = close;
  document.getElementById("changelog-view").onclick = async () => {
    try { await window.meteorAPI.updater.openRepo(); } catch {}
  };
  ov.classList.remove("hidden");
  ov.setAttribute("aria-hidden", "false");
}

async function showChangelogForCurrent() {
  try {
    if (!window.meteorAPI?.updater?.changelog) return;
    const log = await window.meteorAPI.updater.changelog();
    if (log && (log.notes || log.tag)) showChangelog(log);
  } catch (e) { console.warn("changelog", e); }
}

async function maybeShowChangelog(currentVersion) {
  try {
    if (!currentVersion || !window.meteorAPI?.updater?.changelog) return;
    let seen = null;
    try { seen = localStorage.getItem("meteor:changelogSeen"); } catch {}
    if (seen === currentVersion) return;
    const log = await window.meteorAPI.updater.changelog();
    if (!log || (!log.notes && !log.tag)) return; // fetch failed — retry next launch, don't mark seen
    showChangelog(log);
  } catch (e) { console.warn("changelog", e); }
}

async function init() {
  const savedTheme = "light"; // white mode only
  applyTheme(savedTheme);
  const tbtn = document.getElementById("theme-toggle");
  if (tbtn) tbtn.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
    applyTheme(cur);
  });
  if (navigator.platform.toLowerCase().includes("mac")) document.body.classList.add("platform-mac");
  setSidebarVisible(sidebarVisible);
  document.getElementById("sidebar-toggle")?.addEventListener("click", toggleSidebar);
  initProfileMenu();

  // gate: must sign in via Supabase before using Meteor
  try { initAuth(); } catch(e){ console.error("initAuth", e); }
  try { await checkAuth(); } catch(e){ console.error("checkAuth", e); }

  const info = await window.meteorAPI.info();
  // changelog overlay (once per version, after updates)
  try { await maybeShowChangelog(info.version); } catch (e) { console.warn("changelog", e); }
  // sync user UI from info.auth as well
  if (info.auth?.user) updateAuthUserUI(info.auth.user);
  else if (!currentUser) {
    try { const s = await window.meteorAPI.auth.getSession(); if (s?.user) updateAuthUserUI(s.user); } catch {}
  }
  if (currentUser) {
    try { await refreshProjects(); } catch(e){ console.warn("refreshProjects", e); }
    // restore current project if any
    if (currentProjectId) {
      const exists = projectsCache.find(p=>p.id===currentProjectId);
      if (exists) {
        const chats = chatsCache.get(currentProjectId) || [];
        const chatId = chats.some((c) => c.id === currentChatId) ? currentChatId : chats[0]?.id;
        try {
          if (chatId) { const pid = currentProjectId; currentProjectId = null; await openChat(pid, chatId); }
          else await loadProjectWorkspace(exists);
        } catch (e) { console.warn("restore chat", e); }
      } else {
        currentProjectId = null;
        localStorage.removeItem("meteor:currentProjectId");
        renderProjects();
      }
    }
  }
  models = info.models || [];
  currentModel = info.defaultModel && models.find((m) => m.key === info.defaultModel) ? info.defaultModel : models[0]?.key || "glm-5.4";

  const savedChatModel = localStorage.getItem("meteor:chatModel");
  if (savedChatModel && models.find((m) => m.key === savedChatModel)) currentModel = savedChatModel;
  const renderModelOptions = () => {
    els.modelSelect.innerHTML = models.map((m) => {
      const suffix = "";
      return `<option value="${esc(m.key)}">${esc(m.name)}${suffix}</option>`;
    }).join("");
    els.modelSelect.value = currentModel;
  };
  renderModelOptions();
  els.modelSelect.addEventListener("change", (e) => {
    const prev = currentModel;
    currentModel = e.target.value;
    localStorage.setItem("meteor:chatModel", currentModel);
    const m = models.find((x) => x.key === currentModel);
    const prevM = models.find((x) => x.key === prev);
    if (m && prev !== currentModel) {
      const re = currentReasoningEffort ? ` · reasoning ${effortLabel(currentReasoningEffort)}` : "";
      addMsg("system", `switched to ${m.name}${prevM ? ` from ${prevM.name}` : ""}${re}`);
    }
  });

  // reasoning effort — glassy select next to model
  const savedReasoning = localStorage.getItem("meteor:reasoningEffort") || "";
  const allowedReasoning = ["", ...REASONING_EFFORTS];
  if (allowedReasoning.includes(savedReasoning)) currentReasoningEffort = savedReasoning;
  else {
    // migrate stale values (e.g. removed "max") back to Default
    currentReasoningEffort = "";
    localStorage.setItem("meteor:reasoningEffort", currentReasoningEffort);
  }
  if (els.reasoningSelect) {
    els.reasoningSelect.value = currentReasoningEffort;
    els.reasoningSelect.addEventListener("change", (e) => {
      const next = e.target.value;
      currentReasoningEffort = next;
      localStorage.setItem("meteor:reasoningEffort", next);
      const label = effortLabel(next);
      addMsg("system", `reasoning effort → ${label}`);
    });
  }

  els.keyDot.className = `dot ${info.hasKey ? "dot-on" : "dot-off"}`;
  els.keyDot.title = info.hasKey ? `API key present (${info.keySource})` : "No API key — run meteor auth set <key> in the terminal";

  if (!info.hasKey) {
    const b = document.createElement("div");
    b.className = "banner";
    b.textContent = "No API key found. Run:  meteor auth set <your-key>";
    els.messages.append(b);
  }

  const chkAuto = document.getElementById("chk-auto");
  if (chkAuto) {
    chkAuto.checked = autoCreateEnabled;
    chkAuto.addEventListener("change", () => {
      autoCreateEnabled = chkAuto.checked;
      localStorage.setItem("meteor:autoCreate", String(autoCreateEnabled));
    });
  }
  setBuildMode(buildMode);
  document.querySelectorAll("#mode-seg [data-mode]").forEach((btn) => {
    btn.addEventListener("click", () => setBuildMode(btn.dataset.mode));
  });

  const welcome = document.createElement("div");
  welcome.className = "msg assistant";
  welcome.style.display = "none";
  welcome.innerHTML = `<div class="msg-head"><span style="color:var(--accent);display:inline-flex;vertical-align:middle"><svg width="8" height="8" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" fill="currentColor"/></svg></span> meteor</div><div class="msg-body tui-box">┌─ <span class="hl"><span style="display:inline-flex;vertical-align:middle"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 2l2.4 7.2H22l-6.2 4.5 2.4 7.3L12 16.5 5.8 21l2.4-7.3L2 9.2h7.6z"/></svg></span> meteor</span> <span class="fg">v${esc(info.version || "0.2.0")}</span> ──────────────────────┐\n│  AI coding assistant                                  │\n│  <span class="fg">Mercur 1.0</span>                                          │\n└────────────────────────────────────────────┘\n\nAsk anything. Open a folder (<span class="fg">⌘⇧O</span>) and Meteor can read your whole codebase.\n<span class="fg">Build</span> writes files automatically (overwrites ask to apply) · <span class="fg">Plan</span> only previews — toggle at the top.</div>`;
  els.messages.append(welcome);
  // greeting time-of-day
  const greetingEl = document.getElementById("greeting");
  if (greetingEl) {
    const h = new Date().getHours();
    const part = h < 12 ? "Morning" : h < 18 ? "Afternoon" : "Evening";
    greetingEl.textContent = `${part}, nice work today`;
  }

  els.input.addEventListener("keydown", (e) => {
    const popupOpen = mentionState && !document.getElementById("mention-popup")?.classList.contains("hidden");
    if (popupOpen) {
      if (e.key === "ArrowDown") { e.preventDefault(); e.stopImmediatePropagation(); mentionMove(1); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); e.stopImmediatePropagation(); mentionMove(-1); return; }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault(); e.stopImmediatePropagation();
        if (mentionState.matches.length) acceptMention(mentionState.matches[mentionState.sel]);
        else hideMentionPopup();
        return;
      }
      if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); hideMentionPopup(); return; }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      hideMentionPopup();
      sendCurrent();
    }
  });
  els.input.addEventListener("input", () => { autoSizeInput(); updateMentionPopup(); });
  els.input.addEventListener("blur", () => setTimeout(hideMentionPopup, 150));
  autoSizeInput();

  const clearChat = () => {
    if (busy) return;
    setCurrentChat(currentProjectId, null);
    renderProjects();
    chatHistory = [];
    clearAttachedFiles();
    hideMentionPopup();
    els.messages.innerHTML = "";
    els.messages.append(welcome);
    if (!info.hasKey) els.messages.append(document.querySelector(".banner")?.cloneNode(true) || Object.assign(document.createElement("div"), { className: "banner", textContent: "No API key found." }));
    updateCenterVisibility();
  };
  $("#btn-clear")?.addEventListener("click", clearChat);
  $("#btn-new-task")?.addEventListener("click", clearChat);
  // banner dismiss
  $("#banner-close")?.addEventListener("click", () => {
    const b = document.getElementById("sub-banner");
    if (b) b.style.display = "none";
  });
  // template cards fill input
  document.querySelectorAll(".tpl-card").forEach((card) => {
    card.addEventListener("click", () => {
      const title = card.querySelector(".tpl-title")?.textContent?.trim() || "";
      const desc = card.querySelector(".tpl-desc")?.textContent?.trim() || "";
      const prompt = title ? `${title}: ${desc}` : desc;
      els.input.value = prompt;
      autoSizeInput();
      els.input.focus();
    });
  });
  // history rows
  document.querySelectorAll(".sb-history-row").forEach((r) => {
    r.addEventListener("click", () => {
      const q = r.getAttribute("data-query") || r.querySelector("span")?.textContent?.trim() || "";
      if (q) { els.input.value = q; autoSizeInput(); els.input.focus(); }
    });
  });
  // project pill click opens folder
  $("#cc-project")?.addEventListener("click", openWorkspace);
  $("#sb-proj-meteor")?.addEventListener("click", openWorkspace);
  // ── Chat search (left upper corner) ──
  let chatSearchQuery = "";
  function applyChatSearchFilter(){
    const q = chatSearchQuery.trim().toLowerCase();
    const groups = document.querySelectorAll("#sb-projects .project-group");
    let visible = 0;
    groups.forEach(g => {
      if (!q){ g.style.display=""; visible++; return; }
      const row = g.querySelector(".proj-row");
      const text = (row ? row.textContent : "") + " " + (g.textContent || "");
      const match = text.toLowerCase().includes(q);
      g.style.display = match ? "" : "none";
      if (match){
        visible++;
        const chats = g.querySelector(".project-chats");
        if (chats && chats.classList.contains("hidden")){ chats.classList.remove("hidden"); }
      }
    });
    const countEl = document.getElementById("search-count");
    const clearBtn = document.getElementById("search-clear");
    if (q){
      if (clearBtn) clearBtn.style.display = chatSearchQuery ? "inline-flex" : "none";
      if (countEl){ countEl.style.display="block"; countEl.textContent = visible ? `${visible} match${visible===1?"":"es"}` : "No chats found"; }
    } else {
      if (clearBtn) clearBtn.style.display="none";
      if (countEl) countEl.style.display="none";
    }
    document.querySelectorAll("#sb-projects .sb-history-row").forEach(r=>{
      if (!q) { r.style.display=""; return; }
      const t=(r.textContent||"").toLowerCase();
      r.style.display = t.includes(q) ? "" : "none";
    });
  }
  const searchWrap = document.getElementById("search-wrap");
  const searchInput = document.getElementById("chat-search");
  const searchClear = document.getElementById("search-clear");
  $("#sb-search-btn")?.addEventListener("click", () => {
    if (!searchWrap || !searchInput) return;
    // search field is always visible in the sidebar; ⌘K just focuses it
    searchWrap.classList.remove("hidden");
    searchInput.focus();
    searchInput.select();
  });
  if (searchInput){
    searchInput.addEventListener("input", ()=>{
      chatSearchQuery = searchInput.value;
      applyChatSearchFilter();
    });
    searchInput.addEventListener("keydown", (e)=>{
      if (e.key==="Escape"){ e.preventDefault(); chatSearchQuery=""; searchInput.value=""; applyChatSearchFilter(); searchInput.blur(); }
      if (e.key==="Enter"){ const first = document.querySelector("#sb-projects .project-group:not([style*='display: none']) .proj-row"); if (first) first.click(); }
    });
  }
  if (searchClear){
    searchClear.addEventListener("click", ()=>{ chatSearchQuery=""; if(searchInput){ searchInput.value=""; searchInput.focus(); } applyChatSearchFilter(); });
  }
  window.addEventListener("keydown", (e)=>{
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase()==="k"){ e.preventDefault(); const btn=document.getElementById("sb-search-btn"); if(btn) btn.click(); }
  });
  window.__applyChatSearch = applyChatSearchFilter;
  const _rp = renderProjects;
  renderProjects = function(){ _rp(); setTimeout(applyChatSearchFilter, 0); };
  // send btn
  $("#send-btn")?.addEventListener("click", () => { sendCurrent(); });
  // ── Image upload (+ button) ──
  const imageInput = document.getElementById("image-input");
  const composerCard = document.getElementById("composer-card");
  const attachBtn = document.getElementById("btn-attach") || document.querySelector(".cc-plus");
  if (attachBtn && imageInput) {
    attachBtn.addEventListener("click", (e) => {
      e.preventDefault();
      imageInput.click();
    });
  }
  if (imageInput) {
    imageInput.addEventListener("change", () => {
      if (imageInput.files && imageInput.files.length) {
        addPendingFiles(imageInput.files);
        imageInput.value = "";
      }
    });
  }
  // drag & drop on composer
  if (composerCard) {
    const onDragOver = (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files")) {
        e.preventDefault();
        composerCard.classList.add("drag-over");
      }
    };
    const onDragLeave = (e) => {
      if (!composerCard.contains(e.relatedTarget)) composerCard.classList.remove("drag-over");
    };
    const onDrop = (e) => {
      e.preventDefault();
      composerCard.classList.remove("drag-over");
      const files = e.dataTransfer?.files;
      if (files && files.length) addPendingFiles(files);
    };
    composerCard.addEventListener("dragover", onDragOver);
    composerCard.addEventListener("dragenter", onDragOver);
    composerCard.addEventListener("dragleave", onDragLeave);
    composerCard.addEventListener("drop", onDrop);
  }
  // paste image from clipboard
  els.input.addEventListener("paste", (e) => {
    const files = e.clipboardData?.files;
    if (files && files.length) {
      e.preventDefault();
      addPendingFiles(files);
      return;
    }
    // also check dataTransfer items for data URL?
    const items = e.clipboardData?.items;
    if (items) {
      const imageItems = Array.from(items).filter(it=>it.type.startsWith("image/"));
      if (imageItems.length) {
        const files2 = imageItems.map(it=>it.getAsFile()).filter(Boolean);
        if (files2.length) { e.preventDefault(); addPendingFiles(files2); }
      }
    }
  });
  // ESC clears pending images if any
  els.input.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && pendingImages.length) {
      clearPendingImages();
      e.stopPropagation();
    }
  });

  els.editor.addEventListener("input", () => {
    const t = activeTab();
    if (t) t.buffer = els.editor.value;
    setDirty(els.editor.value !== savedContent);
    updateHighlight();
    updateCursorPos();
  });
  els.editor.addEventListener("scroll", () => {
    els.highlight.scrollTop = els.editor.scrollTop;
    els.highlight.scrollLeft = els.editor.scrollLeft;
    els.gutter.scrollTop = els.editor.scrollTop;
  });
  els.editor.addEventListener("keyup", updateCursorPos);
  els.editor.addEventListener("click", updateCursorPos);
  els.editor.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const s = els.editor.selectionStart;
      const ee = els.editor.selectionEnd;
      const v = els.editor.value;
      els.editor.value = v.slice(0, s) + "  " + v.slice(ee);
      els.editor.selectionStart = els.editor.selectionEnd = s + 2;
      const t = activeTab();
      if (t) t.buffer = els.editor.value;
      setDirty(els.editor.value !== savedContent);
      updateHighlight();
      updateCursorPos();
    }
  });

  $("#btn-open")?.addEventListener("click", openFile);
  $("#btn-save")?.addEventListener("click", saveFile);
  $("#btn-new")?.addEventListener("click", newFile);
  $("#btn-folder")?.addEventListener("click", openWorkspace);
  $("#btn-ws-refresh")?.addEventListener("click", refreshWorkspace);
  $("#btn-ws-close")?.addEventListener("click", () => { closeWorkspace(); });
  $("#btn-undo")?.addEventListener("click", undoLast);
  $("#git-refresh")?.addEventListener("click", refreshGitStatus);

  window.addEventListener("keydown", (e) => {
    const mod = e.metaKey || e.ctrlKey;
    // Cmd/Ctrl+J or Ctrl+` toggle terminal
    if (mod && (e.key.toLowerCase() === "j" || e.key === "`" || e.code === "Backquote")) {
      e.preventDefault();
      toggleTerminal();
      return;
    }
    // Cmd/Ctrl+B toggle sidebar
    if (mod && !e.shiftKey && e.key.toLowerCase() === "b") {
      e.preventDefault();
      toggleSidebar();
      return;
    }
    // Cmd/Ctrl+E toggle editor
    if (mod && e.key.toLowerCase() === "e") {
      e.preventDefault();
      toggleEditor();
      return;
    }
    if (!mod) return;
    const key = e.key.toLowerCase();
    if (key === "o" && e.shiftKey) { e.preventDefault(); openWorkspace(); }
    else if (key === "o") { e.preventDefault(); openFile(); }
    if (key === "s") { e.preventDefault(); saveFile(); }
    if (key === "n") { e.preventDefault(); newFile(); }
    if (key === "k") { e.preventDefault(); document.getElementById("btn-clear")?.click(); }
    if (key === "z" && !e.shiftKey) { e.preventDefault(); undoLast(); }
  });
  // refresh git on focus
  window.addEventListener("focus", () => { if (workspace) refreshGitStatus(); });

  bindDivider();
  initTerminal();
  initChatContextMenu();
  initUpdater();
  // terminal toggle wiring
  $("#term-toggle")?.addEventListener("click", toggleTerminal);
  $("#term-toggle-dock")?.addEventListener("click", toggleTerminal);
  $("#term-close")?.addEventListener("click", () => setTerminalVisible(false));
  document.querySelector("#terminal-pane .term-tab small")?.parentElement?.addEventListener("click", (e) => {
    const t = e.target;
    if (t.closest && t.closest("small")) { e.stopPropagation(); setTerminalVisible(false); }
    else if (t.closest && t.closest(".term-tab")) {
      const tab = t.closest(".term-tab");
      const small = tab ? tab.querySelector("small") : null;
      if (small && small.contains(t)) { e.stopPropagation(); setTerminalVisible(false); }
    }
  });
  // editor toggle wiring
  $("#editor-toggle")?.addEventListener("click", toggleEditor);
  $("#editor-toggle-dock")?.addEventListener("click", toggleEditor);
  $("#editor-close")?.addEventListener("click", () => setEditorVisible(false));
  setTerminalVisible(termVisible, { silent: true });
  setEditorVisible(editorVisible, { silent: true });
  try { initMcpSettings(); } catch (e) { console.error("initMcpSettings failed", e); }
  updateHighlight();
  updateCursorPos();
  updateUndoUI();
  refreshGitStatus();
  setFileName("untitled");
  updateCenterVisibility();
  refreshQuotaStatus();
  $("#sb-quota")?.addEventListener("click", () => refreshQuotaStatus());
  window.addEventListener("focus", () => refreshQuotaStatus());
  setInterval(() => refreshQuotaStatus(), 60000);
}

init();

// Eager fallback: ensure settings button works even if init() threw before reaching initMcpSettings
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    try { initMcpSettings(); } catch (e) { console.error(e); }
  }, { once: true });
} else {
  try { initMcpSettings(); } catch (e) { console.error(e); }
}
