// Paper Reader — local active-reading UI (PDF.js original-PDF view + Claude)
import * as pdfjsLib from "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";
pdfjsLib.GlobalWorkerOptions.workerSrc =
  "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";
globalThis.pdfjsLib = pdfjsLib;
const { EventBus, PDFViewer, PDFLinkService } = await import(
  "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/web/pdf_viewer.mjs"
);

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// ---------------------------------------------------------------- state
const S = {
  papers: [],
  path: null,          // currently shown pdf (original or ko)
  origPath: null,      // original pdf (annotations are keyed by this)
  doc: null,
  ann: null,           // annotations json
  notes: { threads: [], quiz: {}, marks: [] },
  figs: { pages: {}, sizes: {} },  // detected figures/tables of the shown pdf (PDF points)
  pendingFocus: null,  // quiz id to flash once its page renders
  pendingMark: null,   // mark id to flash once its page renders
  activeQ: null,
};

// ---------------------------------------------------------------- viewer
const container = $("#viewerContainer");
const eventBus = new EventBus();
const linkService = new PDFLinkService({ eventBus });
const viewer = new PDFViewer({
  container, viewer: $("#viewer"), eventBus, linkService,
  textLayerMode: 1, removePageBorders: true,
});
linkService.setViewer(viewer);
eventBus.on("pagesinit", () => {
  viewer.currentScaleValue = store.get("zoom", "page-width");
  $("#pageInfo").textContent = `1 / ${viewer.pagesCount}`;
  if (S.pendingPage) { viewer.currentPageNumber = Math.min(S.pendingPage, viewer.pagesCount); S.pendingPage = null; }
});
eventBus.on("pagechanging", ({ pageNumber }) => {
  $("#pageInfo").textContent = `${pageNumber} / ${viewer.pagesCount}`;
});
eventBus.on("scalechanging", ({ presetValue, scale }) => {
  store.set("zoom", presetValue || scale);
  $("#zoomPct").textContent = Math.round(scale * 100) + "%";
  hideFig();
});
eventBus.on("textlayerrendered", ({ pageNumber, source }) => decoratePage(pageNumber, source.div));
window.addEventListener("resize", () => {
  if (["page-width", "auto"].includes(viewer.currentScaleValue)) viewer.currentScaleValue = viewer.currentScaleValue;
});
// zoom the PDF (not the browser) — keeps the point under the cursor (or the view centre) in place
const ZMIN = 0.25, ZMAX = 5;
function zoomBy(factor, clientX, clientY) {
  if (!S.doc) return;
  const cr = container.getBoundingClientRect();
  const [top, left] = viewer.containerTopLeft; // PDF.js measures the origin against this
  const x = clientX ?? cr.left + cr.width / 2, y = clientY ?? cr.top + cr.height / 2;
  const target = Math.min(ZMAX, Math.max(ZMIN, viewer.currentScale * factor));
  if (Math.abs(target - viewer.currentScale) < 1e-4) return;
  viewer.updateScale({
    scaleFactor: target / viewer.currentScale,
    origin: [x - cr.left + left, y - cr.top + top],
    drawingDelay: 250,
  });
}
$("#zoomIn").onclick = () => zoomBy(1.15);
$("#zoomOut").onclick = () => zoomBy(1 / 1.15);
$("#zoomFit").onclick = () => (viewer.currentScaleValue = "page-width");
// trackpad pinch arrives as ctrl+wheel; the browser's own pinch can't go below 100%, so handle it here
container.addEventListener("wheel", (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  zoomBy(Math.min(1.25, Math.max(0.8, Math.exp(-dy * 0.01))), e.clientX, e.clientY);
}, { passive: false });
document.addEventListener("keydown", (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
  if (e.key === "=" || e.key === "+") { e.preventDefault(); zoomBy(1.15); }
  else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomBy(1 / 1.15); }
  else if (e.key === "0") { e.preventDefault(); viewer.currentScaleValue = "page-width"; }
});

// ---------------------------------------------------------------- library
const koOf = (p) => p.replace(/\/([^/]+)\.pdf$/i, "/ko/$1_ko.pdf");
async function loadLibrary() {
  S.papers = await fetch("/api/papers").then((r) => r.json());
  renderLibrary();
}
function renderLibrary() {
  const q = $("#libSearch").value.trim().toLowerCase();
  const showKo = $("#showKo").checked;
  const list = $("#paperList");
  list.innerHTML = "";
  let folder = null;
  for (const p of S.papers) {
    const isKo = /(^|\/)ko\//.test(p.path);
    if (isKo && !showKo) continue;
    if (q && !p.path.toLowerCase().includes(q)) continue;
    if (p.folder !== folder) {
      folder = p.folder;
      list.append(el("div", "folder", esc(folder)));
    }
    const b = el("button", "paper" + (p.path === S.path || (!showKo && p.path === S.origPath) ? " on" : ""));
    b.innerHTML = `<span class="nm">${esc(p.name)}</span>${p.hasQuiz ? '<span class="tag">Q</span>' : ""}`;
    b.title = p.path;
    // originals kept only on arXiv open in Korean first; the toolbar switches to the original
    const ko = koOf(p.path);
    b.onclick = () => openPaper(p.remote && S.papers.some((x) => x.path === ko) ? ko : p.path);
    list.append(b);
  }
}
$("#libSearch").oninput = renderLibrary;
$("#showKo").onchange = renderLibrary;
// collapsible side columns (library on the left, explanation/quiz/memo panel on the right)
function setSide(cls, hidden) {
  const app = $("#app");
  if (app.classList.contains(cls) === hidden) return;
  app.classList.toggle(cls, hidden);
  store.set(cls, hidden);
  hideFig();
  // keep "fit width" zoom fitting the new viewer width
  requestAnimationFrame(() => {
    if (["page-width", "auto"].includes(viewer.currentScaleValue)) viewer.currentScaleValue = viewer.currentScaleValue;
  });
}
$("#libClose").onclick = () => setSide("lib-hidden", true);
$("#libOpen").onclick = () => setSide("lib-hidden", false);
$("#panelClose").onclick = () => setSide("panel-hidden", true);
$("#panelOpen").onclick = () => setSide("panel-hidden", false);
$("#app").classList.toggle("lib-hidden", store.get("lib-hidden", false));
$("#app").classList.toggle("panel-hidden", store.get("panel-hidden", false));

// ---------------------------------------------------------------- open paper
async function openPaper(path, { keepNotes = false, page = null } = {}) {
  S.pendingPage = page;
  const isKo = /(^|\/)ko\/[^/]+_ko\.pdf$/i.test(path);
  const orig = isKo ? path.replace(/\/ko\/([^/]+)_ko\.pdf$/i, "/$1.pdf") : path;
  S.path = path;
  S.origPath = S.papers.some((p) => p.path === orig) ? orig : path;
  location.hash = "p=" + encodeURIComponent(path);
  document.body.classList.add("has-doc");
  const title = path.split("/").pop().replace(/\.pdf$/i, "");
  const info = S.papers.find((p) => p.path === S.origPath);
  $("#title").textContent = info?.remote && !isKo ? `${title} — arXiv에서 불러오는 중…` : title;
  $("#arxivLink").hidden = !info?.arxiv;
  if (info?.arxiv) $("#arxivLink").href = "https://arxiv.org/abs/" + info.arxiv;
  renderLibrary();

  const ko = koOf(S.origPath);
  const hasKo = S.papers.some((p) => p.path === ko);
  $("#koToggle").hidden = !hasKo;
  $("#koToggle").textContent = isKo ? "원본 보기" : "한글본 보기";

  if (S.doc) { S.doc.destroy(); S.doc = null; }
  hideFig();
  // before the PDF: a slow or failed download must never leave the previous paper's notes under this path
  if (!keepNotes) {
    const [ann, notes] = await Promise.all([
      fetch("/api/annotations?path=" + encodeURIComponent(S.origPath)).then((r) => r.json()),
      fetch("/api/notes?path=" + encodeURIComponent(S.origPath)).then((r) => r.json()),
    ]);
    if (S.path !== path) return;
    S.ann = ann;
    S.notes = Array.isArray(notes) ? { threads: notes, quiz: {}, marks: [] } : { threads: [], quiz: {}, marks: [], ...notes };
    renderThreads();
    renderQuiz();
    renderMarks();
  }
  const loaded = await Promise.all([
    pdfjsLib.getDocument({
      url: window.PRWEB.pdf(path), disableRange: true,
      // CID fonts (e.g. Apple SD Gothic Neo in the _ko PDFs) need CMaps, or their glyphs are dropped
      cMapUrl: "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/cmaps/", cMapPacked: true,
    }).promise,
    fetch("/api/figures?path=" + encodeURIComponent(path)).then((r) => r.json()).catch(() => null),
  ]).catch(() => null);
  if (S.path !== path) { loaded?.[0].destroy(); return; } // another paper was opened meanwhile
  if (!loaded) {
    $("#title").textContent = `${title} — PDF를 불러오지 못했습니다` + (info?.remote && !isKo ? " (인터넷 연결 확인)" : "");
    return;
  }
  $("#title").textContent = title;
  const [doc, figs] = loaded;
  S.doc = doc;
  S.figs = figs?.pages ? figs : { pages: {}, sizes: {} };

  viewer.setDocument(doc);
  linkService.setDocument(doc);
}
// the paper map (map.js) opens papers through this
window.PR = {
  openPaper: (path, page) => (path === S.path && S.doc && page
    ? (viewer.currentPageNumber = page)
    : openPaper(path, { page })),
};
$("#koToggle").onclick = () => {
  const ko = koOf(S.origPath);
  openPaper(S.path === ko ? S.origPath : ko, { keepNotes: true });
};

// ---------------------------------------------------------------- text matching
// Normalise to [a-z0-9] only so PDF line breaks, hyphenation, ligatures, and spacing don't matter.
const normChar = (c) => c.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");
const normStr = (s) => [...s].map(normChar).join("");

function pageIndex(textLayerDiv) {
  const nodes = [];
  const walker = document.createTreeWalker(textLayerDiv, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walker.nextNode())) nodes.push(n);
  let norm = "";
  const map = []; // per normalized char -> [nodeIdx, offset]
  nodes.forEach((node, ni) => {
    const t = node.nodeValue;
    for (let i = 0; i < t.length; i++) {
      const nc = normChar(t[i]);
      for (const ch of nc) { norm += ch; map.push([ni, i]); }
    }
  });
  return { nodes, norm, map };
}

function findSpan(idx, text) {
  const target = normStr(text);
  if (target.length < 8) return null;
  let at = idx.norm.indexOf(target);
  let len = target.length;
  if (at < 0) {
    // sentence may continue on the next page / around a figure: match head or tail
    for (const k of [120, 70, 40]) {
      if (target.length <= k) continue;
      const head = idx.norm.indexOf(target.slice(0, k));
      if (head >= 0) { at = head; len = Math.min(target.length, idx.norm.length - head); break; }
      const tail = idx.norm.indexOf(target.slice(-k));
      if (tail >= 0) { at = Math.max(0, tail + k - target.length); len = tail + k - at; break; }
    }
  }
  if (at < 0) return null;
  return { start: idx.map[at], end: idx.map[at + len - 1] };
}

// wrap [start,end] (inclusive, node/offset pairs) in spans; edits are applied per node, right-to-left
function wrapRanges(idx, ranges) {
  const perNode = new Map();
  for (const r of ranges) {
    const [sn, so] = r.span.start, [en, eo] = r.span.end;
    for (let ni = sn; ni <= en; ni++) {
      const node = idx.nodes[ni];
      const s = ni === sn ? so : 0;
      const e = ni === en ? eo + 1 : node.nodeValue.length;
      if (e <= s) continue;
      if (!perNode.has(ni)) perNode.set(ni, []);
      perNode.get(ni).push({ s, e, cls: r.cls, data: r.data });
    }
  }
  const firstEls = new Map();
  for (const [ni, parts] of perNode) {
    parts.sort((a, b) => b.s - a.s);
    for (const p of parts) {
      const node = idx.nodes[ni];
      const range = document.createRange();
      range.setStart(node, p.s);
      range.setEnd(node, Math.min(p.e, node.nodeValue.length));
      const w = el("span", p.cls);
      Object.assign(w.dataset, p.data);
      try { range.surroundContents(w); } catch { continue; }
      const key = p.cls + ":" + Object.values(p.data).join();
      const prev = firstEls.get(key);
      if (!prev || (prev.ni > ni) || (prev.ni === ni && prev.s > p.s)) firstEls.set(key, { el: w, ni, s: p.s });
    }
  }
  return firstEls;
}

function decoratePage(pageNumber, pageDiv) {
  const tl = pageDiv.querySelector(".textLayer");
  if (!tl) return;
  pageDiv.querySelectorAll(".kq-badges, .mk-layer").forEach((x) => x.remove());
  const ranges = [];
  const idx = pageIndex(tl);
  const isOrig = S.path === S.origPath;

  if (isOrig && S.ann?.items) {
    for (const it of S.ann.items) {
      if (it.page !== pageNumber) continue;
      const span = findSpan(idx, it.text);
      if (span) ranges.push({ span, cls: "kq-hl", data: { qid: String(it.id) } });
      else console.warn("key sentence not found on page", pageNumber, it.id, it.text.slice(0, 60));
    }
  }
  for (const t of S.notes.threads) {
    if (t.page !== pageNumber || t.path !== S.path || !t.text) continue;
    const span = findSpan(idx, t.text);
    if (span) ranges.push({ span, cls: isTr(t) ? "ex-hl tr" : "ex-hl", data: { tid: t.id } });
  }
  const firsts = ranges.length ? wrapRanges(idx, ranges) : new Map();

  const layer = el("div", "kq-badges");
  pageDiv.append(layer);
  const pr = pageDiv.getBoundingClientRect();
  const used = { left: [], right: [] };
  const memoBadges = drawMarks(pageNumber, pageDiv, tl, pr);

  // quiz badges in the page margin next to each key sentence
  const items = [...firsts.entries()].filter(([k]) => k.startsWith("kq-hl:"))
    .map(([k, v]) => ({ id: +k.split(":")[1], rect: v.el.getBoundingClientRect() }))
    .sort((a, b) => a.rect.top - b.rect.top);
  for (const { id, rect } of items) {
    const side = rect.left - pr.left < pr.width / 2 ? "left" : "right";
    let y = rect.top - pr.top;
    while (used[side].some((u) => Math.abs(u - y) < 22)) y += 22;
    used[side].push(y);
    const b = el("button", "kq-badge" + (S.notes.quiz[id]?.done ? " done" : ""), `Q${id}`);
    b.style.top = y + "px";
    b.style[side] = "6px";
    b.title = "이 문장을 읽으며 생각할 질문";
    b.onclick = (e) => { e.stopPropagation(); openQuiz(id, { scroll: false }); };
    layer.append(b);
  }
  // memo badges (marks that carry a note) share the margins with the Q badges
  for (const { m, rect } of memoBadges) {
    const side = rect.left - pr.left < pr.width / 2 ? "left" : "right";
    let y = rect.top - pr.top;
    while (used[side].some((u) => Math.abs(u - y) < 22)) y += 22;
    used[side].push(y);
    const b = el("button", "mk-badge mk-" + m.color, "✎");
    b.style.top = y + "px";
    b.style[side] = "6px";
    b.title = m.memo;
    b.onclick = (e) => { e.stopPropagation(); const r = b.getBoundingClientRect(); openMarkPop(m.id, r.right, r.bottom); };
    layer.append(b);
  }

  if (S.pendingFocus != null) {
    const target = tl.querySelector(`.kq-hl[data-qid="${S.pendingFocus}"]`);
    if (target) { S.pendingFocus = null; flashQ(target.dataset.qid); }
  }
}

// ---------------------------------------------------------------- highlighter + memo marks
// Marks are drawn as rectangles in a layer *under* the text layer (from Range.getClientRects), so
// they never fight with the quiz / explanation <span> wrappers and work at any zoom level.
const MARK_COLORS = ["yellow", "green", "pink", "blue"];
const pageMarks = (n) => (S.notes.marks || []).filter((m) => m.page === n && m.path === S.path);

function markRange(idx, m) {
  let at = m.at;
  if (idx.norm.slice(at, at + m.len) !== m.ntext) at = idx.norm.indexOf(m.ntext);
  if (at < 0 || !m.len) return null;
  const [sn, so] = idx.map[at], [en, eo] = idx.map[at + m.len - 1];
  const r = document.createRange();
  r.setStart(idx.nodes[sn], so);
  r.setEnd(idx.nodes[en], eo + 1);
  return r;
}
function lineRects(range) {
  const rs = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5)
    .map((r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom })).sort((a, b) => a.l - b.l);
  const out = [];
  for (const r of rs) {  // merge pieces of the same line so translucent fills don't stack
    const o = out.find((x) => Math.abs(x.t - r.t) < 3 && Math.abs(x.b - r.b) < 3 && r.l <= x.r + 6 && r.r >= x.l - 6);
    if (o) { o.l = Math.min(o.l, r.l); o.r = Math.max(o.r, r.r); o.t = Math.min(o.t, r.t); o.b = Math.max(o.b, r.b); }
    else out.push({ ...r });
  }
  return out;
}
function drawMarks(pageNumber, pageDiv, tl, pr) {
  const marks = pageMarks(pageNumber);
  if (!marks.length) return [];
  const idx = pageIndex(tl);
  const layer = el("div", "mk-layer");
  (pageDiv.querySelector(".canvasWrapper") || tl).after(layer);
  const badges = [];
  for (const m of marks) {
    const range = markRange(idx, m);
    if (!range) { console.warn("mark not found", m.id, m.text.slice(0, 40)); continue; }
    const rects = lineRects(range);
    for (const r of rects) {
      const d = el("div", `mk-rect mk-${m.color}${m.style === "ul" ? " ul" : ""}${m.memo ? " memo" : ""}`);
      d.dataset.mid = m.id;
      Object.assign(d.style, {
        left: ((r.l - pr.left) / pr.width) * 100 + "%", top: ((r.t - pr.top) / pr.height) * 100 + "%",
        width: ((r.r - r.l) / pr.width) * 100 + "%", height: ((r.b - r.t) / pr.height) * 100 + "%",
      });
      layer.append(d);
    }
    if (m.memo && rects.length) badges.push({ m, rect: { left: rects[0].l, top: rects[0].t } });
  }
  if (S.pendingMark) {
    const hit = layer.querySelector(`[data-mid="${S.pendingMark}"]`);
    if (hit) { const id = S.pendingMark; S.pendingMark = null; requestAnimationFrame(() => flashMark(id)); }
  }
  return badges;
}
function redrawMarks(pageNumber) {
  const pv = viewer.getPageView(pageNumber - 1);
  if (pv?.div.querySelector(".textLayer")) decoratePage(pageNumber, pv.div);
}
function markAtPoint(x, y, pageEl) {
  for (const d of pageEl?.querySelectorAll(".mk-rect") || []) {
    const r = d.getBoundingClientRect();
    if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 2 && y <= r.bottom + 2) return d.dataset.mid;
  }
  return null;
}
function flashMark(id) {
  const ds = document.querySelectorAll(`.mk-rect[data-mid="${id}"]`);
  if (!ds.length) return false;
  scrollWithin(container, ds[0]);
  ds.forEach((d) => { d.classList.remove("flash"); void d.offsetWidth; d.classList.add("flash"); });
  return true;
}
function goToMark(m) {
  if (m.path !== S.path) return;
  S.pendingMark = null;
  if (!flashMark(m.id)) { S.pendingMark = m.id; viewer.currentPageNumber = m.page; }
}

// current selection → [{page, at, len, ntext, text}] — one entry per page the selection touches
function selectionAnchors() {
  const sel = window.getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return [];
  const range = sel.getRangeAt(0);
  const out = [];
  for (const pageEl of container.querySelectorAll(".page")) {
    const tl = pageEl.querySelector(".textLayer");
    if (!tl || !range.intersectsNode(tl)) continue;
    const idx = pageIndex(tl);
    let a = -1, b = -1;
    idx.map.forEach(([ni, off], k) => {
      const node = idx.nodes[ni];
      if (range.isPointInRange(node, off) && range.isPointInRange(node, off + 1)) { if (a < 0) a = k; b = k; }
    });
    if (a < 0) continue;
    const sub = range.cloneRange(); // this page's part of the selection, for display
    if (!tl.contains(range.startContainer)) sub.setStart(tl, 0);
    if (!tl.contains(range.endContainer)) sub.setEnd(tl, tl.childNodes.length);
    out.push({ page: +pageEl.dataset.pageNumber, at: a, len: b - a + 1, ntext: idx.norm.slice(a, b + 1), text: cleanSel(sub.toString()) });
  }
  return out;
}
// a highlight that crosses a page break is stored as one mark per page sharing `group`; the first is the leader
const groupOf = (m) => (m.group ? S.notes.marks.filter((k) => k.group === m.group) : [m]);
const leaderOf = (m) => groupOf(m)[0] || m;
const groupText = (m) => groupOf(m).map((k) => k.text).join(" ");
const groupPages = (m) => { const ps = groupOf(m).map((k) => k.page); return ps.length > 1 ? `${ps[0]}–${ps.at(-1)}` : `${ps[0]}`; };
function redrawGroup(m) { for (const k of groupOf(m)) redrawMarks(k.page); }

function createMark({ color = "yellow", style = "hl", memo = false } = {}) {
  const ancs = selectionAnchors();
  if (!ancs.length || !selCtx) return;
  const base = "m" + Date.now().toString(36), created = new Date().toISOString();
  const group = ancs.length > 1 ? base : undefined;
  const parts = ancs.map((a, i) => ({
    id: i ? `${base}-${i}` : base, path: S.path, ...a, ...(group ? { group } : {}),
    text: ancs.length > 1 ? a.text : selCtx.text, color, style, memo: "", created,
  }));
  (S.notes.marks ||= []).push(...parts);
  const m = parts[0];
  hideMenu();
  window.getSelection().removeAllRanges();
  saveNotes();
  for (const k of parts) redrawMarks(k.page);
  renderMarks();
  if (memo) {
    const d = document.querySelector(`.mk-rect[data-mid="${m.id}"]`);
    const r = d?.getBoundingClientRect();
    openMarkPop(m.id, r ? r.left : innerWidth / 2, r ? r.bottom : innerHeight / 2, { focus: true });
  }
}

// ---- mark popover (click a highlight)
const pop = $("#markPop");
let popMark = null;
function openMarkPop(id, x, y, { focus = false } = {}) {
  const hit = S.notes.marks.find((k) => k.id === id);
  if (!hit) return;
  const m = leaderOf(hit);
  hideMenu();
  popMark = m;
  pop.hidden = false;
  pop.querySelectorAll(".sw").forEach((b) => b.classList.toggle("on", b.dataset.color === m.color));
  pop.querySelector('[data-act="ul"]').classList.toggle("on", m.style === "ul");
  const ta = pop.querySelector("textarea");
  ta.value = m.memo || "";
  ta._had = !!m.memo;
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  pop.style.left = Math.min(Math.max(8, x - 20), innerWidth - pw - 8) + "px";
  pop.style.top = (y + 8 + ph > innerHeight - 8 ? Math.max(8, y - ph - 30) : y + 8) + "px";
  if (focus) setTimeout(() => ta.focus(), 0);
}
function closeMarkPop() {
  if (!popMark) return;
  const m = popMark, ta = pop.querySelector("textarea");
  popMark = null;
  pop.hidden = true;
  if (ta._had !== !!m.memo) redrawGroup(m); // memo badge appears/disappears
}
pop.querySelectorAll(".sw").forEach((b) => (b.onclick = () => {
  if (!popMark) return;
  for (const k of groupOf(popMark)) k.color = b.dataset.color;
  pop.querySelectorAll(".sw").forEach((x) => x.classList.toggle("on", x === b));
  saveNotes(); redrawGroup(popMark); renderMarks();
}));
pop.querySelector('[data-act="ul"]').onclick = (e) => {
  if (!popMark) return;
  const style = popMark.style === "ul" ? "hl" : "ul";
  for (const k of groupOf(popMark)) k.style = style;
  e.currentTarget.classList.toggle("on", style === "ul");
  saveNotes(); redrawGroup(popMark); renderMarks();
};
pop.querySelector('[data-act="del"]').onclick = () => {
  if (!popMark) return;
  const m = popMark, grp = groupOf(m);
  S.notes.marks = S.notes.marks.filter((k) => !grp.includes(k));
  popMark = null; pop.hidden = true;
  saveNotes(); for (const k of grp) redrawMarks(k.page); renderMarks();
};
pop.querySelector('[data-act="explain"]').onclick = () => {
  if (!popMark) return;
  const m = popMark;
  closeMarkPop();
  newThread({ text: groupText(m), page: m.page, mode: "explain", label: "설명" });
};
pop.querySelector("textarea").oninput = (e) => {
  if (!popMark) return;
  popMark.memo = e.target.value;
  saveNotes();
  renderMarks();
};
document.addEventListener("mousedown", (e) => {
  if (popMark && !pop.contains(e.target) && !e.target.closest(".mk-badge")) closeMarkPop();
});

// ---- 메모 tab
function renderMarks() {
  const marks = (S.notes.marks || []).filter((m) => leaderOf(m) === m).sort((a, b) => a.page - b.page || a.at - b.at);
  $("#markCount").textContent = marks.length || "";
  $("#marksEmpty").hidden = !!marks.length;
  const list = $("#markList");
  if (list.contains(document.activeElement) && document.activeElement.tagName === "TEXTAREA") return; // typing there
  list.innerHTML = "";
  for (const m of marks) {
    const card = el("div", "mitem mk-" + m.color);
    const head = el("div", "mhead");
    const ko = m.path !== S.origPath ? ' <span class="tag">한글본</span>' : "";
    head.innerHTML = `<span class="mtext${m.style === "ul" ? " ul" : ""}">${esc(groupText(m))}</span><span class="pg">p.${groupPages(m)}${ko}</span>`;
    head.title = "클릭: 해당 위치로 이동";
    head.onclick = () => goToMark(m);
    const ta = el("textarea");
    ta.placeholder = "메모…";
    ta.value = m.memo || "";
    ta.rows = Math.min(6, Math.max(1, (m.memo || "").split("\n").length));
    ta.oninput = () => {
      const had = !!m.memo;
      m.memo = ta.value;
      saveNotes();
      if (had !== !!m.memo) redrawMarks(m.page);
    };
    const del = el("button", "x", "삭제");
    del.onclick = () => {
      const grp = groupOf(m);
      S.notes.marks = S.notes.marks.filter((k) => !grp.includes(k));
      saveNotes(); for (const k of grp) redrawMarks(k.page); renderMarks();
    };
    const foot = el("div", "mfoot");
    foot.innerHTML = `<span>${new Date(m.created).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>`;
    foot.append(del);
    card.append(head, ta, foot);
    list.append(card);
  }
}

// ---------------------------------------------------------------- figure / table hover → explain
const figHover = el("div", "fig-hover");
const figBtn = el("button", "fig-btn");
figHover.append(figBtn);
let figCur = null;
function hideFig() { figCur = null; figHover.remove(); }
function figAt(e) {
  const pageEl = e.target.closest?.(".page");
  if (!pageEl) return null;
  const n = +pageEl.dataset.pageNumber;
  const figs = S.figs.pages[n], size = S.figs.sizes[n];
  if (!figs || !size) return null;
  const r = pageEl.getBoundingClientRect();
  const x = ((e.clientX - r.left) / r.width) * size[0], y = ((e.clientY - r.top) / r.height) * size[1];
  const f = figs.find((f) => x >= f.bbox[0] && x <= f.bbox[2] && y >= f.bbox[1] && y <= f.bbox[3]);
  return f ? { pageEl, n, f, size } : null;
}
container.addEventListener("mousemove", (e) => {
  if (e.buttons || !menu.hidden) return hideFig();
  const hit = figAt(e);
  if (!hit) return hideFig();
  if (figCur?.f === hit.f && figHover.parentElement === hit.pageEl) return;
  figCur = hit;
  const { f, size } = hit;
  Object.assign(figHover.style, {
    left: (f.bbox[0] / size[0]) * 100 + "%", top: (f.bbox[1] / size[1]) * 100 + "%",
    width: ((f.bbox[2] - f.bbox[0]) / size[0]) * 100 + "%", height: ((f.bbox[3] - f.bbox[1]) / size[1]) * 100 + "%",
  });
  const what = f.kind === "table" ? "표" : "그림";
  figBtn.innerHTML = `<span class="star">✦</span> 이 ${what}(${esc(f.label)}) 풀어서 설명받기`;
  hit.pageEl.append(figHover);
}, { passive: true });
container.addEventListener("mouseleave", hideFig);
figBtn.onclick = (e) => {
  e.stopPropagation();
  if (!figCur) return;
  const { n, f } = figCur;
  hideFig();
  newThread({
    page: n, text: null, label: `${f.label} 설명`,
    fig: { page: n, id: f.id, label: f.label, kind: f.kind },
  });
};
function scrollToFig(t) {
  const f = (S.figs.pages[t.fig.page] || []).find((x) => x.id === t.fig.id);
  const size = S.figs.sizes[t.fig.page];
  const pv = viewer.getPageView(t.fig.page - 1);
  if (!f || !size || !pv) { viewer.currentPageNumber = t.fig.page; return; }
  const pr = pv.div.getBoundingClientRect(), cr = container.getBoundingClientRect();
  const y = pr.top - cr.top + container.scrollTop + (f.bbox[1] / size[1]) * pr.height;
  container.scrollTo({ top: Math.max(0, y - 40) });
}

function redecorateAll() {
  // re-render text layers so highlights reflect new notes/annotations
  for (let i = 0; i < viewer.pagesCount; i++) {
    const pv = viewer.getPageView(i);
    const tl = pv?.div.querySelector(".textLayer");
    if (!tl) continue;
    tl.querySelectorAll(".kq-hl, .ex-hl").forEach((w) => w.replaceWith(...w.childNodes));
    tl.normalize();
    decoratePage(i + 1, pv.div);
  }
}

// scroll a scroll-container so `target` sits at ~1/3 height (no scrollIntoView: it cancels parallel smooth scrolls)
function scrollWithin(box, target, frac = 0.33) {
  const top = target.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
  box.scrollTo({ top: Math.max(0, top - box.clientHeight * frac) });
}
function flashQ(qid) {
  const spans = document.querySelectorAll(`.kq-hl[data-qid="${qid}"]`);
  if (!spans.length) return false;
  scrollWithin(container, spans[0]);
  spans.forEach((s) => { s.classList.remove("flash"); void s.offsetWidth; s.classList.add("flash"); });
  return true;
}
function goToQ(it) {
  S.pendingFocus = null;
  if (!flashQ(it.id)) {
    S.pendingFocus = it.id;
    viewer.currentPageNumber = it.page;
  }
}

container.addEventListener("click", (e) => {
  if (window.getSelection().isCollapsed && !e.target.closest(".kq-badge, .mk-badge, .fig-btn")) {
    const mid = markAtPoint(e.clientX, e.clientY, e.target.closest(".page"));
    if (mid) return openMarkPop(mid, e.clientX, e.clientY, { focus: true });
  }
  const q = e.target.closest(".kq-hl");
  if (q && window.getSelection().isCollapsed) return openQuiz(+q.dataset.qid, { scroll: false });
  const t = e.target.closest(".ex-hl");
  if (t && window.getSelection().isCollapsed) {
    const tab = t.classList.contains("tr") ? "translate" : "explain";
    setTab(tab);
    const card = document.getElementById("t-" + t.dataset.tid);
    if (card) scrollWithin($("#tab-" + tab), card, 0.02);
  }
});
$("#showHl").onchange = (e) => document.body.classList.toggle("hide-hl", !e.target.checked);

// ---------------------------------------------------------------- selection menu
const menu = $("#selMenu");
let selCtx = null;
function cleanSel(s) {
  return s.replace(/(\w)-\s*\n\s*(\w)/g, "$1$2").replace(/\s*\n\s*/g, " ").replace(/\s{2,}/g, " ").trim();
}
document.addEventListener("mouseup", (e) => {
  if (menu.contains(e.target)) return;
  setTimeout(() => {
    const sel = window.getSelection();
    const text = sel.toString();
    if (!text.trim() || !container.contains(sel.anchorNode)) { hideMenu(); return; }
    const pageEl = sel.anchorNode.parentElement?.closest(".page");
    const page = pageEl ? +pageEl.dataset.pageNumber : null;
    selCtx = { raw: text, text: cleanSel(text), page };
    // Anchor the menu to the selected line nearest the mouse-up point. (The range's bounding box can be
    // taller than the window when the drag crosses pages, which used to push the menu off-screen.)
    const px = e.clientX || innerWidth / 2, py = e.clientY || innerHeight / 2;
    let best = null, bd = Infinity;
    for (const r of sel.getRangeAt(0).getClientRects()) {
      if (r.width < 1 || r.bottom < 0 || r.top > innerHeight) continue;
      const d = Math.abs((r.top + r.bottom) / 2 - py) * 4 + Math.max(0, r.left - px, px - r.right);
      if (d < bd) { bd = d; best = r; }
    }
    const top = best ? best.top : py - 10, bottom = best ? best.bottom : py + 10;
    menu.hidden = false;
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    const x = Math.min(Math.max(8, px - mw / 2), innerWidth - mw - 8);
    let y = top - mh - 8;
    if (y < 50) y = bottom + 8;
    y = Math.min(Math.max(8, y), innerHeight - mh - 8);
    menu.style.left = x + "px";
    menu.style.top = y + "px";
  }, 10);
});
function hideMenu() { menu.hidden = true; }
container.addEventListener("scroll", hideMenu, { passive: true });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { hideMenu(); closeMarkPop(); } });
menu.querySelectorAll("button[data-mode]").forEach((b) => (b.onclick = () => {
  if (selCtx) newThread({ ...selCtx, mode: b.dataset.mode, label: b.textContent });
}));
menu.querySelectorAll(".sw").forEach((b) => (b.onclick = () => createMark({ color: b.dataset.color })));
menu.querySelector('[data-act="ul"]').onclick = () => createMark({ color: "pink", style: "ul" });
menu.querySelector('[data-act="memo"]').onclick = () => createMark({ color: "yellow", memo: true });
// keep the text selection alive while clicking menu buttons
menu.addEventListener("mousedown", (e) => { if (e.target.tagName !== "INPUT") e.preventDefault(); });
$("#selAsk").onsubmit = (e) => {
  e.preventDefault();
  const inp = $("#selAsk input");
  if (selCtx && inp.value.trim()) newThread({ ...selCtx, question: inp.value.trim(), label: inp.value.trim() });
  inp.value = "";
};

// ---------------------------------------------------------------- markdown + math
function renderMd(src) {
  const math = [];
  const stash = (tex, display) => {
    try { math.push(katex.renderToString(tex, { displayMode: display, throwOnError: false })); }
    catch { math.push(esc(tex)); }
    return `@@M${math.length - 1}@@`;
  };
  let s = src
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => stash(t, true))
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, t) => stash(t, true))
    .replace(/\\\((.+?)\\\)/g, (_, t) => stash(t, false))
    .replace(/(^|[^\\$])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\d)/g, (_, pre, t) => pre + stash(t, false));
  let html = DOMPurify.sanitize(marked.parse(s, { breaks: false, gfm: true }));
  return html.replace(/@@M(\d+)@@/g, (_, i) => math[+i]);
}

// ---------------------------------------------------------------- Claude streaming
async function streamAsk(payload, onText, signal) {
  const res = await fetch("/api/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: S.path, model: $("#model").value, ...payload }),
    signal,
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let out = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
    onText(out);
  }
  return out;
}
function liveRender(target, text) {
  if (target._raf) return;
  target._raf = requestAnimationFrame(() => {
    target._raf = 0;
    target.innerHTML = renderMd(target._text || "");
  });
  target._text = text;
}

// ---------------------------------------------------------------- explanation threads
let saveTimer;
function saveNotes() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fetch("/api/notes", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: S.origPath, notes: S.notes }),
    });
    const p = S.papers.find((x) => x.path === S.origPath);
    if (p) p.hasNotes = true;
  }, 300);
}

function setTab(name) {
  setSide("panel-hidden", false); // explaining / opening a quiz brings the panel back
  document.querySelectorAll(".tabs button[data-tab]").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t.id === "tab-" + name));
}
document.querySelectorAll(".tabs button[data-tab]").forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));

function newThread({ text, page, mode, question, label, fig }) {
  hideMenu();
  window.getSelection().removeAllRanges();
  const t = {
    id: Date.now().toString(36), path: S.path, page, text, mode: mode || null,
    created: new Date().toISOString(),
    messages: [{ role: "user", content: label || "설명" }],
  };
  if (fig) t.fig = fig;
  S.notes.threads.unshift(t);
  const tab = isTr(t) ? "translate" : "explain";
  setTab(tab);
  renderThreads();
  $("#tab-" + tab).scrollTop = 0;
  runTurn(t, fig ? { path: t.path, figure: fig } : { text, page, mode, question });
}

async function runTurn(t, payload) {
  const msg = { role: "assistant", content: "" };
  t.messages.push(msg);
  const card = document.getElementById("t-" + t.id);
  const box = el("div", "msg bot md pending");
  card.querySelector(".msgs").append(box);
  const ctrl = new AbortController();
  const stop = card.querySelector(".stop");
  stop.hidden = false;
  stop.onclick = () => ctrl.abort();
  try {
    msg.content = await streamAsk(payload, (txt) => { msg.content = txt; liveRender(box, txt); }, ctrl.signal);
  } catch (e) {
    if (e.name !== "AbortError") msg.content += `\n\n⚠️ ${e.message}`;
    else msg.content += "\n\n*(중지됨)*";
  }
  box.classList.remove("pending");
  box.innerHTML = renderMd(msg.content);
  stop.hidden = true;
  saveNotes();
  if (t.messages.length === 2) redecorateAll();
}

function threadCard(t) {
  const card = el("div", "thread");
  card.id = "t-" + t.id;
  const q = el("blockquote", "quote" + (t.fig ? " fig" : ""));
  if (t.fig) {
    const src = window.PRWEB.fig(t.path, t.fig.id);
    q.innerHTML = `<span class="pg">p.${t.fig.page}</span><b>${esc(t.fig.label)}</b><img loading="lazy" onerror="this.onerror=null;this.alt='그림은 원본 PDF에서 확인하세요'" src="${src}" alt="${esc(t.fig.label)}">`;
  } else q.innerHTML = `<span class="pg">p.${t.page ?? "?"}</span>${esc(t.text)}`;
  q.title = "클릭: 해당 위치로 이동 / 펼치기";
  q.onclick = () => {
    q.classList.toggle("open");
    if (t.fig) { if (t.path === S.path) scrollToFig(t); return; }
    if (t.page && t.path === S.path) {
      const hit = document.querySelector(`.ex-hl[data-tid="${t.id}"]`);
      if (hit) scrollWithin(container, hit);
      else viewer.currentPageNumber = t.page;
    }
  };
  const meta = el("div", "meta");
  meta.innerHTML = `<span>${new Date(t.created).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>`;
  const stop = el("button", "x stop", "중지");
  stop.hidden = true;
  const del = el("button", "x", "삭제");
  del.onclick = () => {
    S.notes.threads = S.notes.threads.filter((x) => x !== t);
    card.remove(); saveNotes(); redecorateAll();
    $("#trCount").textContent = S.notes.threads.filter(isTr).length || "";
  };
  meta.append(stop, del);
  const msgs = el("div", "msgs");
  for (const m of t.messages) {
    const b = el("div", "msg " + (m.role === "user" ? "user" : "bot md"));
    if (m.role === "user") b.textContent = "› " + m.content;
    else b.innerHTML = renderMd(m.content);
    msgs.append(b);
  }
  const f = el("form", "followup");
  f.innerHTML = `<input placeholder="이어서 질문…" autocomplete="off"><button class="btn">보내기</button>`;
  f.onsubmit = (e) => {
    e.preventDefault();
    const v = f.querySelector("input").value.trim();
    if (!v) return;
    f.querySelector("input").value = "";
    const history = t.messages.map((m) => ({ role: m.role, content: m.content }));
    t.messages.push({ role: "user", content: v });
    const ub = el("div", "msg user"); ub.textContent = "› " + v; msgs.append(ub);
    runTurn(t, t.fig ? { path: t.path, figure: t.fig, question: v, history }
      : { text: t.text, page: t.page, question: v, history });
  };
  card.append(q, meta, msgs, f);
  return card;
}
// 해석 (translate) threads live in their own tab; everything else is 설명
const isTr = (t) => t.mode === "translate" && !t.fig;
function renderThreads() {
  const ex = $("#threads"), tr = $("#trThreads");
  ex.innerHTML = tr.innerHTML = "";
  let n = 0;
  for (const t of S.notes.threads) {
    if (isTr(t)) { tr.append(threadCard(t)); n++; } else ex.append(threadCard(t));
  }
  $("#trCount").textContent = n || "";
}

// ---------------------------------------------------------------- quiz
const ROLE_KO = { problem: "문제", claim: "주장", method: "방법", insight: "통찰", result: "결과", evidence: "근거", limitation: "한계", definition: "정의", setup: "설정" };
// ---- quiz generation (Opus, via /api/quiz/generate) — jobs survive switching papers
const GEN = {}; // origPath -> { status, chars, t0, error }
function genBox() {
  const g = GEN[S.origPath];
  if (!g) return "";
  const sec = Math.round((Date.now() - g.t0) / 1000);
  if (g.error) return `<div class="gen err">⚠️ 생성 실패: ${esc(g.error)}</div>`;
  return `<div class="gen"><span class="spin"></span><div><b>${esc(g.status)}</b><br>
    <span class="sub">경과 ${sec}s${g.chars ? ` · ${(g.chars / 1000).toFixed(1)}k자 작성` : ""} — 보통 1~3분 걸려요. 다른 논문을 봐도 계속 진행됩니다.</span></div></div>`;
}
setInterval(() => { if (GEN[S.origPath] && !GEN[S.origPath].error) { const b = $("#genSlot"); if (b) b.innerHTML = genBox(); } }, 1000);

async function generateQuiz() {
  const path = S.origPath;
  if (!path || (GEN[path] && !GEN[path].error)) return;
  if (S.ann?.items?.length && !confirm("핵심 문장 퀴즈를 Opus로 새로 만들까요? (지금 퀴즈와 내 답안은 초기화됩니다)")) return;
  GEN[path] = { status: "준비 중…", chars: 0, t0: Date.now() };
  if (path === S.origPath) renderQuiz();
  try {
    const res = await fetch("/api/quiz/generate", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = "", result = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const [tag, ...rest] = line.split(" "); const arg = rest.join(" ");
        if (tag === "STATUS") GEN[path].status = arg;
        else if (tag === "PROGRESS") GEN[path].chars = +arg;
        else if (tag === "RESULT") result = JSON.parse(arg);
        else if (tag === "ERROR") throw new Error(arg);
        if (path === S.origPath && $("#genSlot")) $("#genSlot").innerHTML = genBox();
      }
    }
    if (!result) throw new Error("서버 응답이 끊겼습니다");
    delete GEN[path];
    const p = S.papers.find((x) => x.path === path);
    if (p) p.hasQuiz = true;
    renderLibrary();
    if (path === S.origPath) {
      S.ann = result;
      S.notes.quiz = {};
      saveNotes();
      renderQuiz();
      redecorateAll();
      setTab("quiz");
    }
  } catch (e) {
    GEN[path] = { ...(GEN[path] || {}), error: e.message };
    if (path === S.origPath) renderQuiz();
  }
}

function renderQuiz() {
  const list = $("#quizList"), intro = $("#quizIntro");
  list.innerHTML = "";
  const items = S.ann?.items || [];
  const g = GEN[S.origPath];
  $("#quizCount").textContent = items.length ? items.length : "";
  $("#hlWrap").hidden = !items.length;
  if (!items.length) {
    intro.innerHTML = `<div class="hint">이 논문에는 아직 핵심 문장 퀴즈가 없어요.<br>
      <button class="btn q big" id="genBtn">✦ Opus로 핵심 문장 퀴즈 만들기</button><br>
      <span class="sub">핵심 문장 ~10개를 골라 본문에 하이라이트하고, 읽으면서 생각할 질문을 붙여요.</span></div>
      <div id="genSlot">${genBox()}</div>`;
  } else {
    intro.innerHTML = `<div class="qtop"><span>핵심 문장 ${items.length}개 — 본문의 <b style="color:var(--q)">Q</b> 배지나 아래 버튼을 눌러 질문을 보고, 읽으면서 답해 보세요.</span>
      <button class="btn" id="genBtn" title="Opus로 다시 생성">다시 만들기</button></div>
      <div id="genSlot">${genBox()}</div>` +
      (S.ann.summary ? `<div class="summary md">${renderMd(S.ann.summary)}</div>` : "");
    for (const it of items) list.append(quizCard(it));
  }
  const b = $("#genBtn");
  b.onclick = generateQuiz;
  b.disabled = !!(g && !g.error);
}

function quizCard(it) {
  const st = (S.notes.quiz[it.id] ||= { answers: {}, feedback: {}, done: false });
  const card = el("div", "qitem" + (st.done ? " done" : ""));
  card.id = "q-" + it.id;
  const head = el("div", "qhead");
  head.innerHTML = `<span class="qnum">Q${it.id}</span>
    <span class="qtext">${it.role ? `<span class="role">${esc(ROLE_KO[it.role] || it.role)}</span>` : ""}${esc(it.text)} <span class="pg">p.${it.page}${it.section ? " · " + esc(it.section) : ""}</span></span>`;
  const qb = el("button", "btn q qbtn", "퀴즈");
  head.append(qb);
  head.onclick = (e) => { if (e.target === qb) return; goToQ(it); };
  qb.onclick = () => openQuiz(it.id, { scroll: true });

  const body = el("div", "quiz");
  (it.questions || []).forEach((qq, qi) => {
    const q = typeof qq === "string" ? { q: qq } : qq;
    const wrap = el("div");
    wrap.innerHTML = `<div class="question">${renderMd(q.q)}</div>`;
    const ta = el("textarea");
    ta.placeholder = "읽으면서 내 생각을 적어보세요 (선택)";
    ta.value = st.answers[qi] || "";
    ta.oninput = () => { st.answers[qi] = ta.value; saveNotes(); };
    const row = el("div", "row");
    const fbBtn = el("button", "btn primary", "Claude 피드백");
    const hintBtn = el("button", "btn", "생각할 포인트 보기");
    const fb = el("div", "fb md");
    if (st.feedback[qi]) fb.innerHTML = renderMd(st.feedback[qi]); else fb.hidden = true;
    const reveal = el("div", "reveal md");
    reveal.hidden = true;
    if (q.hint) reveal.innerHTML = renderMd(q.hint); else hintBtn.hidden = true;
    hintBtn.onclick = () => { reveal.hidden = !reveal.hidden; hintBtn.textContent = reveal.hidden ? "생각할 포인트 보기" : "숨기기"; };
    fbBtn.onclick = async () => {
      if (!ta.value.trim()) { ta.focus(); ta.placeholder = "먼저 답을 적어주세요 :)"; return; }
      fbBtn.disabled = true; fb.hidden = false; fb.classList.add("pending");
      const txt = await streamAsk(
        { text: it.text, page: it.page, quiz: { question: q.q, answer: ta.value } },
        (t) => liveRender(fb, t),
      ).catch((e) => "⚠️ " + e.message);
      fb.classList.remove("pending");
      fb.innerHTML = renderMd(txt);
      st.feedback[qi] = txt;
      fbBtn.disabled = false;
      saveNotes();
    };
    row.append(fbBtn, hintBtn);
    wrap.append(ta, row, reveal, fb);
    body.append(wrap);
  });
  const doneRow = el("div", "row");
  const doneBtn = el("button", "btn", st.done ? "✓ 완료됨" : "완료 표시");
  doneBtn.onclick = () => {
    st.done = !st.done;
    card.classList.toggle("done", st.done);
    doneBtn.textContent = st.done ? "✓ 완료됨" : "완료 표시";
    document.querySelectorAll(".kq-badge").forEach((b) => { if (b.textContent === `Q${it.id}`) b.classList.toggle("done", st.done); });
    saveNotes();
  };
  doneRow.append(doneBtn);
  body.append(doneRow);
  card.append(head, body);
  return card;
}

function openQuiz(id, { scroll }) {
  setTab("quiz");
  const it = S.ann?.items.find((x) => x.id === id);
  if (!it) return;
  document.querySelectorAll(".qitem").forEach((c) => c.classList.toggle("active", c.id === "q-" + id));
  const card = document.getElementById("q-" + id);
  card.classList.add("open");
  scrollWithin($("#tab-quiz"), card, 0.02);
  if (scroll) goToQ(it); else flashQ(id);
}

// ---------------------------------------------------------------- boot
await loadLibrary();
const m = location.hash.match(/p=([^&]+)/);
const startPath = m ? decodeURIComponent(m[1]) : store.get("last", null);
if (startPath && S.papers.some((p) => p.path === startPath)) openPaper(startPath);
window.addEventListener("beforeunload", () => store.set("last", S.path));
$("#model").value = store.get("model", "sonnet");
$("#model").onchange = (e) => store.set("model", e.target.value);
