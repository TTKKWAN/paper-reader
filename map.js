// Paper map — a Prezi-style zoomable canvas comparing the papers read so far.
// Data: GET /api/map (paper_reader/map/map.json + per-paper note stats).
// Frames: 지도(ring of papers + shared concepts) · 공통점 · 차이점 · 포지셔닝 · 비교표.
// Click a paper → the camera flies into it and its key figure fills the frame; click the figure → lightbox.

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const figUrl = (path, f) =>
  window.PRWEB.fig(path, f.id);

const CARD_W = 1280, CARD_H = 820, NEAR = 0.5, SMIN = 0.03, SMAX = 4;
const STATUS_KO = { read: "읽음", reading: "읽는 중" };

const view = $("#mapView"), stage = $("#mvStage"), world = $("#mvWorld");
const tip = $("#mvTip"), light = $("#mvLight"), toastEl = $("#mvToast");

const M = {
  data: null, papers: [], byId: {}, boxes: {}, steps: [], step: 0,
  cam: { x: 0, y: 0, s: 0.2 }, anim: null, sticky: null, open: false, built: false, near: null,
};

// ---------------------------------------------------------------- open / close
async function openMap() {
  M.open = true;
  view.hidden = false;
  document.body.classList.add("map-open");
  store.set("mapOpen", true);
  await load();
}
function closeMap() {
  M.open = false;
  view.hidden = true;
  closeLight();
  document.body.classList.remove("map-open");
  store.set("mapOpen", false);
}
for (const id of ["mapOpenLib", "mapOpenBar"]) $("#" + id)?.addEventListener("click", openMap);
$("#mvBack").onclick = closeMap;

async function load() {
  const first = !M.built;
  M.data = await fetch("/api/map").then((r) => r.json());
  M.papers = [...M.data.papers].sort((a, b) => (a.arxiv || "").localeCompare(b.arxiv || ""));
  M.byId = Object.fromEntries(M.papers.map((p) => [p.id, p]));
  $("#mvTitle").textContent = M.data.title || "논문 지도";
  build();
  if (first) { M.built = true; goStep(store.get("mapStep", 0), { instant: true }); }
  else apply();
}

// ---------------------------------------------------------------- build world
function build() {
  world.innerHTML = '<svg id="mvEdges"><defs><marker id="mvArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z"/></marker></defs></svg>';
  M.boxes = {};
  const ps = M.papers, n = ps.length;

  // ring of paper cards (ellipse, clockwise from the top, oldest first)
  const Rx = Math.max(2300, (n * (CARD_W + 260)) / (2 * Math.PI * 0.82));
  const Ry = Math.max(1350, Rx * 0.59);
  ps.forEach((p, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(n, 1);
    const x = n === 1 ? 0 : Rx * Math.cos(a), y = n === 1 ? -Ry : Ry * Math.sin(a);
    p._x = x; p._y = y;
    const c = node("div", "pc", cardHTML(p));
    c.dataset.pid = p.id;
    c.style.cssText = `left:${x - CARD_W / 2}px;top:${y - CARD_H / 2}px;width:${CARD_W}px;height:${CARD_H}px;--c:${p.color}`;
    world.append(c);
  });
  const ring = { x: -Rx - CARD_W / 2, y: -Ry - CARD_H / 2, w: 2 * Rx + CARD_W, h: 2 * Ry + CARD_H };

  // hub (title) in the middle
  const hub = node("div", "hub", `
    <div class="hub-k">PAPER MAP · ${n}편</div>
    <h1>${esc(M.data.title)}</h1>
    <p>${esc(M.data.subtitle || "")}</p>
    <div class="hub-how">논문 클릭 → 핵심 피규어 · 개념 클릭 → 연결 강조 · <kbd>←</kbd><kbd>→</kbd> 경로 이동 · <kbd>Esc</kbd> 전체</div>`);
  world.append(hub);
  const hb = place(hub, 0, 0);

  // concept nodes: start near the centroid of their papers, then relax overlaps
  const cons = (M.data.concepts || []).map((c) => {
    const members = ps.filter((p) => (p.concepts || []).includes(c.id));
    if (!members.length) return null;
    const el = node("div", "mc " + (c.kind || "idea"), esc(c.label));
    el.dataset.cid = c.id;
    el.title = c.desc || "";
    world.append(el);
    const cx = members.reduce((s, p) => s + p._x, 0) / members.length;
    const cy = members.reduce((s, p) => s + p._y, 0) / members.length;
    return { c, el, members, x: cx * 0.62, y: cy * 0.62, w: el.offsetWidth, h: el.offsetHeight };
  }).filter(Boolean);
  relax(cons, hb, Rx - CARD_W / 2 - 80, Ry - CARD_H / 2 - 60);
  for (const k of cons) { k.el.style.left = k.x - k.w / 2 + "px"; k.el.style.top = k.y - k.h / 2 + "px"; }

  // edges
  const svg = $("#mvEdges");
  for (const k of cons) {
    for (const p of k.members) {
      const [ex, ey] = rectEdge(p._x, p._y, CARD_W / 2, CARD_H / 2, k.x, k.y);
      svgEl(svg, "path", { d: `M${k.x},${k.y} L${ex},${ey}`, class: "e-pc", "data-p": p.id, "data-c": k.c.id, style: `--c:${p.color}` });
    }
  }
  for (const p of ps) {
    for (const l of p.links || []) {
      const q = M.byId[l.to];
      if (!q) continue;
      const [x1, y1] = rectEdge(p._x, p._y, CARD_W / 2 + 10, CARD_H / 2 + 10, q._x, q._y);
      const [x2, y2] = rectEdge(q._x, q._y, CARD_W / 2 + 24, CARD_H / 2 + 24, p._x, p._y);
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2, len = Math.hypot(mx, my) || 1;
      const bend = 0.28 * Math.hypot(x2 - x1, y2 - y1);
      const qx = mx + (mx / len) * bend, qy = my + (my / len) * bend;   // bow outward, away from the hub
      svgEl(svg, "path", { d: `M${x1},${y1} Q${qx},${qy} ${x2},${y2}`, class: "e-pp", "data-p": p.id, "data-q": q.id, "marker-end": "url(#mvArrow)", style: `--c:${p.color}` });
      const t = svgEl(svg, "text", { x: 0.25 * x1 + 0.5 * qx + 0.25 * x2, y: 0.25 * y1 + 0.5 * qy + 0.25 * y2, class: "e-lb", "data-p": p.id, "data-q": q.id });
      t.textContent = l.type || "";
    }
  }

  // side frames around the ring
  const gap = 520;
  const fCommon = frame("common", commonHTML(), 2200);
  const fDiff = frame("diff", diffHTML(), 520 + n * 560);
  const fPos = frame("pos", posHTML(), 3900);
  const fCmp = frame("cmp", cmpHTML(), 340 + n * 500);
  M.boxes.common = place(fCommon, ring.x - gap - fCommon.offsetWidth / 2, 0);
  M.boxes.diff = place(fDiff, ring.x + ring.w + gap + fDiff.offsetWidth / 2, 0);
  M.boxes.pos = place(fPos, 0, ring.y - gap - fPos.offsetHeight / 2);
  M.boxes.cmp = place(fCmp, 0, ring.y + ring.h + gap + fCmp.offsetHeight / 2);
  M.boxes.home = ring;
  layoutSpectrum(fPos);
  for (const p of ps) M.boxes["p:" + p.id] = { x: p._x - CARD_W / 2, y: p._y - CARD_H / 2, w: CARD_W, h: CARD_H };

  M.steps = [
    { key: "home", label: "지도" },
    { key: "common", label: "공통점" },
    { key: "diff", label: "차이점" },
    ...ps.map((p) => ({ key: "p:" + p.id, label: p.short, color: p.color })),
    { key: "pos", label: "포지셔닝" },
    { key: "cmp", label: "비교표" },
  ];
  M.near = null;
  renderPath();
  applySticky();
}

function node(tag, cls, html) {
  const e = document.createElement(tag);
  e.className = cls;
  e.innerHTML = html;
  return e;
}
function svgEl(svg, tag, attrs) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  svg.append(e);
  return e;
}
function place(el, cx, cy) {
  const w = el.offsetWidth, h = el.offsetHeight;
  el.style.left = cx - w / 2 + "px";
  el.style.top = cy - h / 2 + "px";
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}
function frame(key, html, width) {
  const f = node("section", "mf mf-" + key, html);
  f.dataset.frame = key;
  f.style.width = width + "px";
  world.append(f);
  return f;
}
// point where the segment from a rect's centre towards (tx, ty) leaves the rect
function rectEdge(cx, cy, hw, hh, tx, ty) {
  const dx = tx - cx, dy = ty - cy;
  const k = Math.min(hw / Math.abs(dx || 1e-9), hh / Math.abs(dy || 1e-9));
  return k >= 1 ? [tx, ty] : [cx + dx * k, cy + dy * k];
}
function relax(items, hub, ex, ey) {
  const pad = 46;
  for (let it = 0; it < 300; it++) {
    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        const ox = (a.w + b.w) / 2 + pad - Math.abs(a.x - b.x);
        const oy = (a.h + b.h) / 2 + pad - Math.abs(a.y - b.y);
        if (ox > 0 && oy > 0) {
          if (ox < oy * 2.2) { const s = (a.x < b.x ? -1 : 1) * ox / 2; a.x += s; b.x -= s; }
          else { const s = (a.y < b.y ? -1 : 1) * oy / 2; a.y += s; b.y -= s; }
        }
      }
      // keep out of the hub
      const hx = hub.w / 2 + a.w / 2 + pad - Math.abs(a.x), hy = hub.h / 2 + a.h / 2 + pad - Math.abs(a.y);
      if (hx > 0 && hy > 0) { if (hy < hx * 1.4) a.y += (a.y < 0 ? -1 : 1) * hy; else a.x += (a.x < 0 ? -1 : 1) * hx; }
      // stay inside the ring
      const r = Math.hypot(a.x / ex, a.y / ey);
      if (r > 1) { a.x /= r; a.y /= r; }
    }
  }
}

// ---------------------------------------------------------------- HTML pieces
const chip = (p, on = true, big = false) =>
  `<button class="chip${on ? "" : " off"}${big ? " big" : ""}" data-goto="${p.id}" style="--c:${p.color}"><i></i>${esc(p.short)}</button>`;

function cardHTML(p) {
  const st = p.stats || {};
  const figs = [p.keyFig, ...(p.figs || [])].filter(Boolean);
  const incoming = M.papers.flatMap((q) => (q.links || []).filter((l) => l.to === p.id).map((l) => ({ ...l, other: q.id, dir: "in" })));
  const rel = [...(p.links || []).map((l) => ({ ...l, other: l.to, dir: "out" })), ...incoming].filter((l) => M.byId[l.other]);
  const conceptLabel = Object.fromEntries((M.data.concepts || []).map((c) => [c.id, c]));
  const reading = p.status === "reading";
  const sec = (title, body) => (body ? `<div class="sec"><h4>${title}</h4>${body}</div>` : "");
  return `
  <div class="pc-band"><span class="pc-short">${esc(p.short)}</span>
    <span class="pc-date">${esc(p.date || "")}</span>${reading ? '<span class="pc-reading">읽는 중</span>' : ""}</div>
  <div class="pc-head">
    <div class="pc-names">
      <div class="pc-short">${esc(p.short)}</div>
      <div class="pc-title">${esc(p.title || "")}</div>
      <div class="pc-meta">arXiv ${esc(p.arxiv || "")} · ${esc(p.date || "")} · ${esc(p.org || "")}</div>
    </div>
    <div class="pc-acts">
      <button class="pc-status ${p.status}" title="읽음 / 읽는 중 전환">${STATUS_KO[p.status] || "읽음"}</button>
      <button class="pc-open" title="리더에서 논문 열기">PDF 열기</button>
      <button class="pc-more" title="지도에서 빼기">⋯</button>
    </div>
  </div>
  <div class="pc-one">${esc(p.oneLiner || "")}</div>
  <div class="pc-body">
    <div class="pc-figcol">
      <div class="pc-fig" data-fig="0" title="크게 보기">${p.keyFig ? `<img alt="" src="${figUrl(p.path, p.keyFig)}">` : '<span class="nofig">피규어 없음</span>'}
        ${p.keyFig ? `<span class="pc-figlb">KEY · ${esc(p.keyFig.id.replace(/^p\d+-/, ""))} · p.${p.keyFig.page}</span>` : ""}</div>
      <div class="pc-fignote">${esc(p.keyFig?.note || "")}</div>
      <div class="pc-thumbs">${figs.slice(1).map((f, i) => `<button class="pc-thumb" data-fig="${i + 1}" title="${esc(f.note || f.id)}"><img alt="" data-src="${figUrl(p.path, f)}"><span>${esc(f.id.replace(/^p\d+-/, ""))}</span></button>`).join("")}</div>
    </div>
    <div class="pc-text mv-scroll">
      ${sec("문제", `<p>${esc(p.problem)}</p>`)}
      ${sec("핵심 아이디어", `<p class="idea">${esc(p.idea)}</p>`)}
      ${sec("어떻게", p.how?.length ? `<ul>${p.how.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>` : "")}
      ${sec("결과", p.results?.length ? `<div class="res">${p.results.map((r) => `<span><b>${esc(r.v)}</b>${esc(r.k)}</span>`).join("")}</div>` : "")}
      ${sec(reading ? "읽으면서 확인할 것" : "한계 · 물음표", p.limits?.length ? `<ul>${p.limits.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>` : "")}
      ${sec("다른 논문과의 관계", rel.length ? `<div class="rel">${rel.map((l) => `<div>${chip(M.byId[l.other])}<em>${l.dir === "out" ? "→" : "←"} ${esc(l.type || "")}</em><span>${esc(l.text || "")}</span></div>`).join("")}</div>` : "")}
      ${sec("개념", `<div class="tags">${(p.concepts || []).map((c) => `<button class="tag" data-cid="${c}">${esc(conceptLabel[c]?.label || c)}</button>`).join("")}</div>`)}
      ${sec("내 기록", `<p class="stats">설명 스레드 ${st.threads || 0} · 형광펜/메모 ${st.marks || 0} · 퀴즈 답 ${st.quiz || 0}${st.hasQuiz ? " · 퀴즈 있음" : ""}</p>`)}
    </div>
  </div>`;
}

function commonHTML() {
  const items = M.data.common || [];
  return `
  <div class="mf-k">공통점</div>
  <h2>다 같이 믿는 것</h2>
  <p class="mf-sub">논문들이 공유하는 전제. 흐린 칩 = 그 전제를 <b>공유하지 않는</b> 논문 — 여기서 차이가 시작된다.</p>
  <div class="cm-grid">${items.map((c, i) => `
    <div class="cm${c.new ? " new" : ""}">
      <div class="cm-n">${String(i + 1).padStart(2, "0")}</div>
      <h3>${esc(c.title)}</h3>
      <p>${esc(c.text)}</p>
      <div class="chips">${M.papers.map((p) => chip(p, (c.papers || []).includes(p.id))).join("")}</div>
      <div class="cm-count">${(c.papers || []).filter((id) => M.byId[id]).length} / ${M.papers.length}</div>
    </div>`).join("")}</div>`;
}

function diffHTML() {
  const ps = M.papers;
  const cols = `grid-template-columns: 480px repeat(${ps.length}, 1fr)`;
  return `
  <div class="mf-k">차이점</div>
  <h2>같은 질문, 다른 답 — 핵심 아이디어가 갈리는 곳</h2>
  <p class="mf-sub">각 행은 설계 선택 하나. 열을 따라 읽으면 그 논문의 철학, 행을 따라 읽으면 갈림길.</p>
  <div class="df" style="${cols}">
    <div class="df-h df-q"></div>
    ${ps.map((p) => `<div class="df-h" style="--c:${p.color}">${chip(p, true, true)}<div class="df-one">${esc(p.compare?.gist || "")}</div></div>`).join("")}
    ${(M.data.axes || []).map((a, i) => `
      <div class="df-q"><span>Q${i + 1}</span>${esc(a.q)}</div>
      ${ps.map((p) => `<div class="df-a" style="--c:${p.color}">${esc(a.a?.[p.id] || "—")}</div>`).join("")}`).join("")}
  </div>`;
}

function cmpHTML() {
  const ps = M.papers;
  const cols = `grid-template-columns: 300px repeat(${ps.length}, 1fr)`;
  return `
  <div class="mf-k">비교표</div>
  <h2>한눈에 비교</h2>
  <div class="ct" style="${cols}">
    <div class="ct-h"></div>
    ${ps.map((p) => `<div class="ct-h" style="--c:${p.color}">${chip(p, true, true)}<div class="ct-st">${STATUS_KO[p.status] || ""} · ${esc(p.date || "")}</div></div>`).join("")}
    ${(M.data.rows || []).map((r) => `
      <div class="ct-l">${esc(r.label)}</div>
      ${ps.map((p) => `<div class="ct-c${r.id === "gist" ? " gist" : ""}" style="--c:${p.color}">${esc(p.compare?.[r.id] || "—")}</div>`).join("")}`).join("")}
  </div>`;
}

function posHTML() {
  const ps = M.papers, W = 1500, H = 1050;
  const sf = M.data.spectrumFig;
  return `
  <div class="mf-k">포지셔닝</div>
  <h2>어디에 서 있나</h2>
  <div class="pos-wrap">
    <div class="quad">
      <h3>무엇을 학습하나</h3>
      <div class="q-plot" style="width:${W}px;height:${H}px">
        <span class="q-lab tl">정책을 학습 · harness는 고정</span>
        <span class="q-lab tr">harness도 진화 + 정책도 학습</span>
        <span class="q-lab bl">고정 harness · frozen 정책</span>
        <span class="q-lab br">harness만 진화 · 정책은 frozen/없음</span>
        <span class="q-ax x">harness · 외부 기억이 경험으로 진화한다 →</span>
        <span class="q-ax y">정책 가중치를 학습한다 →</span>
        ${ps.filter((p) => p.quad).map((p) => `<button class="q-dot" data-goto="${p.id}" style="--c:${p.color};left:${(0.07 + 0.86 * p.quad.x) * W}px;top:${(0.93 - 0.86 * p.quad.y) * H}px"><i></i><span>${esc(p.short)}</span></button>`).join("")}
      </div>
    </div>
    <div class="spec">
      <h3>Frontier 모델은 무엇을 출력하나?</h3>
      <p class="mf-sub">로봇 제어 인터페이스 5가지 (a)–(e)${sf ? " — 그림 출처: Bridging Fig. 8" : ""}. 논문 위치는 대략적인 해석.</p>
      ${sf ? `<img class="spec-img" alt="" src="${figUrl(sf.path, sf)}">` : ""}
      <div class="spec-axis">${(M.data.spectrum || []).map((s, i) => `<span style="left:${specFrac(i) * 100}%">(${esc(s.key)}) ${esc(s.label)}</span>`).join("")}</div>
      <div class="spec-chips">${ps.flatMap((p) => (p.spectrum || []).map((v) => `<span class="spec-c" data-v="${v}">${chip(p)}</span>`)).join("")}</div>
    </div>
  </div>`;
}
// column centres of the five panels in Bridging Fig. 8 (fraction of image width)
const specFrac = (v) => 0.096 + v * 0.194;
function layoutSpectrum(f) {
  const box = $(".spec-chips", f);
  if (!box) return;
  const W = box.offsetWidth, rows = [];
  for (const c of [...box.children].sort((a, b) => a.dataset.v - b.dataset.v)) {
    const w = c.offsetWidth, x = Math.max(0, Math.min(W - w, specFrac(+c.dataset.v) * W - w / 2));
    let r = rows.findIndex((end) => end + 16 <= x);
    if (r < 0) { r = rows.length; rows.push(0); }
    rows[r] = x + w;
    c.style.left = x + "px";
    c.style.top = r * 64 + "px";
  }
  box.style.height = rows.length * 64 + 10 + "px";
}

// ---------------------------------------------------------------- camera
function metrics() {
  const r = stage.getBoundingClientRect();
  return { w: r.width, h: r.height, cx: r.width / 2, cy: (r.height - 64) / 2, left: r.left, top: r.top };
}
function apply() {
  const { cx, cy } = metrics(), { x, y, s } = M.cam;
  world.style.transform = `translate(${cx - x * s}px, ${cy - y * s}px) scale(${s})`;
  const g = 90 * s;
  stage.style.backgroundSize = `${g}px ${g}px`;
  stage.style.backgroundPosition = `${cx - x * s}px ${cy - y * s}px`;
  const near = s >= NEAR;
  if (near !== M.near) {
    M.near = near;
    world.classList.toggle("lod-near", near);
    world.classList.toggle("lod-far", !near);
    if (near) for (const img of world.querySelectorAll("img[data-src]")) { img.src = img.dataset.src; img.removeAttribute("data-src"); }
  }
}
function fitCam(b, pad = 56) {
  const { w, h } = metrics();
  const s = Math.min((w - 2 * pad) / b.w, (h - 64 - 2 * pad) / b.h);
  return { x: b.x + b.w / 2, y: b.y + b.h / 2, s: Math.max(SMIN, Math.min(SMAX, s)) };
}
// smooth zoom-out → pan → zoom-in path (van Wijk & Nuij), like Prezi's camera
function flyTo(to, { instant = false } = {}) {
  cancelAnimationFrame(M.anim);
  if (instant) { M.cam = { ...to }; apply(); return; }
  const from = { ...M.cam }, { w: W } = metrics();
  const rho = 1.35, w0 = W / from.s, w1 = W / to.s;
  const dx = to.x - from.x, dy = to.y - from.y, u1 = Math.hypot(dx, dy);
  let S, at;
  if (u1 < 1e-3) {
    S = Math.log(w1 / w0) / rho;
    at = (t) => ({ x: from.x, y: from.y, s: W / (w0 * Math.exp(rho * t * S)) });
    S = Math.abs(S);
  } else {
    const b = (i) => (w1 * w1 - w0 * w0 + (i ? -1 : 1) * rho ** 4 * u1 * u1) / (2 * (i ? w1 : w0) * rho * rho * u1);
    const r = (i) => Math.log(Math.sqrt(b(i) ** 2 + 1) - b(i));
    const r0 = r(0), r1 = r(1);
    S = (r1 - r0) / rho;
    at = (t) => {
      const sv = t * S;
      const u = (w0 / (rho * rho)) * (Math.cosh(r0) * Math.tanh(rho * sv + r0) - Math.sinh(r0));
      const wv = (w0 * Math.cosh(r0)) / Math.cosh(rho * sv + r0);
      return { x: from.x + (dx * u) / u1, y: from.y + (dy * u) / u1, s: W / wv };
    };
  }
  const dur = Math.max(450, Math.min(1700, S * 520));
  const t0 = performance.now();
  world.classList.add("moving");
  const tick = (now) => {
    const t = Math.min(1, (now - t0) / dur);
    const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
    M.cam = t === 1 ? { ...to } : at(e);
    apply();
    if (t < 1) M.anim = requestAnimationFrame(tick);
    else world.classList.remove("moving");
  };
  M.anim = requestAnimationFrame(tick);
}
function goStep(i, opts) {
  if (!M.steps.length) return;
  M.step = Math.max(0, Math.min(M.steps.length - 1, i));
  store.set("mapStep", M.step);
  const b = M.boxes[M.steps[M.step].key];
  if (b) flyTo(fitCam(b, M.steps[M.step].key.startsWith("p:") ? 28 : 56), opts);
  renderPath();
}
const goKey = (key) => { const i = M.steps.findIndex((s) => s.key === key); if (i >= 0) goStep(i); };

function renderPath() {
  const nav = $("#mvPath");
  const st = M.steps[M.step] || {};
  nav.innerHTML = `<button class="pp-arrow" data-d="-1" title="이전 (←)">‹</button>
    ${M.steps.map((s, i) => `<button class="pp-dot${i === M.step ? " on" : ""}${s.color ? " paper" : ""}" data-i="${i}" title="${esc(s.label)}" style="${s.color ? `--c:${s.color}` : ""}"></button>`).join("")}
    <button class="pp-arrow" data-d="1" title="다음 (→)">›</button>
    <span class="pp-label">${M.step + 1} / ${M.steps.length} · ${esc(st.label || "")}</span>`;
  for (const b of view.querySelectorAll(".mv-tabs button")) b.classList.toggle("on", b.dataset.key === st.key);
}
$("#mvPath").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.d) goStep(M.step + +b.dataset.d);
  else goStep(+b.dataset.i);
});
view.querySelector(".mv-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-key]");
  if (b) goKey(b.dataset.key);
});

// ---------------------------------------------------------------- pointer: pan / zoom / click
let drag = null, dragged = false;
stage.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target.closest(".mv-scroll") && M.near) return;
  drag = { x: e.clientX, y: e.clientY, cam: { ...M.cam } };
  dragged = false;
});
window.addEventListener("pointermove", (e) => {
  if (!M.open) return;
  if (drag) {
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!dragged && Math.hypot(dx, dy) > 4) { dragged = true; cancelAnimationFrame(M.anim); stage.classList.add("grabbing"); hideTip(); }
    if (dragged) { M.cam = { ...drag.cam, x: drag.cam.x - dx / drag.cam.s, y: drag.cam.y - dy / drag.cam.s }; apply(); }
    return;
  }
  hover(e);
});
window.addEventListener("pointerup", () => { drag = null; stage.classList.remove("grabbing"); });

stage.addEventListener("wheel", (e) => {
  const sc = e.target.closest(".mv-scroll");
  if (sc && M.near && !e.ctrlKey && sc.scrollHeight > sc.clientHeight + 1) {
    const down = e.deltaY > 0;
    if ((down && sc.scrollTop + sc.clientHeight < sc.scrollHeight - 1) || (!down && sc.scrollTop > 0)) return; // let it scroll
  }
  e.preventDefault();
  cancelAnimationFrame(M.anim);
  world.classList.remove("moving");
  const k = Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.0016));
  zoomAt(e.clientX, e.clientY, k);
}, { passive: false });
function zoomAt(clientX, clientY, k) {
  const { cx, cy, left, top } = metrics();
  const sx = clientX - left - cx, sy = clientY - top - cy;
  const wx = sx / M.cam.s + M.cam.x, wy = sy / M.cam.s + M.cam.y;
  const s = Math.max(SMIN, Math.min(SMAX, M.cam.s * k));
  M.cam = { x: wx - sx / s, y: wy - sy / s, s };
  apply();
}
stage.addEventListener("dblclick", (e) => {
  if (e.target.closest(".pc, .mf, .mc, .hub")) return;
  zoomAt(e.clientX, e.clientY, 1.8);
});

stage.addEventListener("click", (e) => {
  if (dragged) { dragged = false; return; }
  const t = e.target;
  const goto = t.closest("[data-goto]");
  if (goto) return goKey("p:" + goto.dataset.goto);
  const tag = t.closest("[data-cid]");
  if (tag) return toggleSticky({ concept: tag.dataset.cid }, tag.classList.contains("tag"));
  const card = t.closest(".pc");
  if (card) {
    const p = M.byId[card.dataset.pid];
    const focused = M.steps[M.step]?.key === "p:" + p.id && M.near;
    if (t.closest(".pc-open")) return openInReader(p, null);
    if (t.closest(".pc-status")) return toggleStatus(p);
    if (t.closest(".pc-more")) return removePaper(p);
    const f = t.closest("[data-fig]");
    if (f && focused) return openLight(p, +f.dataset.fig);
    if (!focused) return goKey("p:" + p.id);
    return;
  }
  const fr = t.closest(".mf");
  if (fr && M.steps[M.step]?.key !== fr.dataset.frame) return goKey(fr.dataset.frame);
  if (t.closest(".hub")) return goKey("home");
  if (!t.closest(".mf")) toggleSticky(null);
});

// ---------------------------------------------------------------- highlight (Obsidian-style)
function hlSet(sel) {
  world.classList.toggle("hl", !!sel);
  for (const el of world.querySelectorAll(".on-hl")) el.classList.remove("on-hl");
  if (!sel) return;
  const papers = new Set(), concepts = new Set();
  if (sel.concept) {
    concepts.add(sel.concept);
    for (const p of M.papers) if ((p.concepts || []).includes(sel.concept)) papers.add(p.id);
  }
  if (sel.paper) {
    papers.add(sel.paper);
    for (const c of M.byId[sel.paper]?.concepts || []) concepts.add(c);
  }
  const mark = (q) => world.querySelectorAll(q).forEach((el) => el.classList.add("on-hl"));
  papers.forEach((id) => mark(`.pc[data-pid="${id}"]`));
  concepts.forEach((id) => mark(`.mc[data-cid="${id}"]`));
  for (const el of world.querySelectorAll(".e-pc")) {
    const on = sel.concept ? el.dataset.c === sel.concept : el.dataset.p === sel.paper;
    if (on) el.classList.add("on-hl");
  }
  if (sel.paper) {
    for (const el of world.querySelectorAll(".e-pp, .e-lb")) {
      if (el.dataset.p === sel.paper || el.dataset.q === sel.paper) {
        el.classList.add("on-hl");
        world.querySelector(`.pc[data-pid="${el.dataset.p === sel.paper ? el.dataset.q : el.dataset.p}"]`)?.classList.add("on-hl");
      }
    }
  }
}
function toggleSticky(sel, fly = false) {
  const same = sel && M.sticky && sel.concept === M.sticky.concept;
  M.sticky = same ? null : sel;
  applySticky();
  if (M.sticky && fly) goKey("home");
  if (M.sticky?.concept) {
    const c = (M.data.concepts || []).find((k) => k.id === M.sticky.concept);
    const n = M.papers.filter((p) => (p.concepts || []).includes(c.id)).length;
    toast(`<b>${esc(c.label)}</b> — ${esc(c.desc || "")} <span class="muted">(${n}편)</span>`, 5000);
  }
}
const applySticky = () => hlSet(M.sticky);

let hoverKey = null;
function hover(e) {
  if (!view.contains(e.target) || light.hidden === false) return hideTip();
  const card = e.target.closest(".pc"), con = e.target.closest(".mc");
  const key = card ? "p:" + card.dataset.pid : con ? "c:" + con.dataset.cid : null;
  if (key !== hoverKey) {
    hoverKey = key;
    if (!M.sticky) hlSet(card ? { paper: card.dataset.pid } : con ? { concept: con.dataset.cid } : null);
  }
  if (card && !M.near) {
    const p = M.byId[card.dataset.pid];
    showTip(e, `<b style="color:${p.color}">${esc(p.short)}</b> <span class="muted">${esc(p.date || "")}${p.status === "reading" ? " · 읽는 중" : ""}</span><br>${esc(p.oneLiner || "")}<div class="muted small">클릭하면 확대 → 핵심 피규어</div>`);
  } else if (con) {
    const c = (M.data.concepts || []).find((k) => k.id === con.dataset.cid);
    showTip(e, `<b>${esc(c?.label)}</b><br>${esc(c?.desc || "")}`);
  } else hideTip();
}
function showTip(e, html) {
  const r = stage.getBoundingClientRect();
  tip.innerHTML = html;
  tip.hidden = false;
  const x = Math.min(e.clientX - r.left + 16, r.width - tip.offsetWidth - 10);
  const y = Math.min(e.clientY - r.top + 18, r.height - tip.offsetHeight - 10);
  tip.style.transform = `translate(${x}px, ${y}px)`;
}
function hideTip() { tip.hidden = true; }
stage.addEventListener("pointerleave", () => { hideTip(); hoverKey = null; if (!M.sticky) hlSet(null); });

// ---------------------------------------------------------------- lightbox (key figure, big)
const LB = { p: null, i: 0 };
function openLight(p, i) {
  LB.p = p;
  const figs = [p.keyFig, ...(p.figs || [])].filter(Boolean);
  LB.i = (i + figs.length) % figs.length;
  const f = figs[LB.i];
  light.hidden = false;
  light.style.setProperty("--c", p.color);
  $(".lb-name", light).textContent = `${p.short} · ${f.id.replace(/^p\d+-/, "")}${LB.i === 0 ? " (핵심)" : ""}`;
  $(".lb-note", light).textContent = f.note || "";
  $(".lb-pdf", light).textContent = `PDF p.${f.page}에서 보기`;
  const img = $(".lb-img img", light);
  if (img.getAttribute("src") !== figUrl(p.path, f)) { img.src = figUrl(p.path, f); }
  $(".lb-strip", light).innerHTML = figs.map((g, k) =>
    `<button class="${k === LB.i ? "on" : ""}" data-k="${k}" title="${esc(g.note || "")}"><img alt="" src="${figUrl(p.path, g)}"><span>${esc(g.id.replace(/^p\d+-/, ""))}</span></button>`).join("");
  hideTip();
}
function closeLight() { light.hidden = true; }
light.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) { if (e.target === light || e.target.classList.contains("lb-img")) closeLight(); return; }
  if (b.classList.contains("lb-x")) return closeLight();
  if (b.classList.contains("lb-prev")) return openLight(LB.p, LB.i - 1);
  if (b.classList.contains("lb-next")) return openLight(LB.p, LB.i + 1);
  if (b.dataset.k) return openLight(LB.p, +b.dataset.k);
  if (b.classList.contains("lb-pdf")) {
    const f = [LB.p.keyFig, ...(LB.p.figs || [])][LB.i];
    return openInReader(LB.p, f.page);
  }
});

// ---------------------------------------------------------------- actions
function openInReader(p, page) {
  closeMap();
  window.PR?.openPaper(p.path, page);
}
async function toggleStatus(p) {
  const status = p.status === "reading" ? "read" : "reading";
  await fetch("/api/map/patch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: p.id, status }) });
  await load();
  toast(`${esc(p.short)} → ${STATUS_KO[status]}`);
}
async function removePaper(p) {
  if (!confirm(`'${p.short}'을(를) 지도에서 뺄까요? (논문 파일·메모는 그대로)`)) return;
  await fetch("/api/map/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: p.id }) });
  M.step = 0;
  await load();
  goStep(0);
}

let toastTimer;
function toast(html, ms = 2600) {
  toastEl.innerHTML = html;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => (toastEl.hidden = true), ms);
}

// ---------------------------------------------------------------- add a paper (Opus writes the entry)
const addPop = $("#mvAddPop");
$("#mvAdd").onclick = async () => {
  if (!addPop.hidden) { addPop.hidden = true; return; }
  const all = await fetch("/api/papers").then((r) => r.json());
  const inMap = new Set(M.papers.map((p) => p.path));
  const cands = all.filter((p) => !/(^|\/)ko\//.test(p.path) && !inMap.has(p.path));
  addPop.innerHTML = `
    <div class="ap-h">지도에 논문 추가 <span class="muted">Opus가 논문을 읽고 기존 논문들과 비교해 카드·공통점·차이점을 채워요 (1~3분)</span></div>
    <div class="ap-st"><label><input type="radio" name="apst" value="read" checked> 다 읽음</label>
      <label><input type="radio" name="apst" value="reading"> 읽는 중</label></div>
    <input class="ap-q" placeholder="검색…" autocomplete="off">
    <div class="ap-list">${cands.map((p) => `<button data-path="${esc(p.path)}"><span>${esc(p.name)}</span><em>${esc(p.folder)}</em></button>`).join("") || '<p class="muted">추가할 논문이 없어요.</p>'}</div>`;
  addPop.hidden = false;
  const q = $(".ap-q", addPop);
  q.oninput = () => { for (const b of addPop.querySelectorAll(".ap-list button")) b.hidden = !b.dataset.path.toLowerCase().includes(q.value.toLowerCase()); };
  q.focus();
};
addPop.addEventListener("click", (e) => {
  const b = e.target.closest(".ap-list button");
  if (!b) return;
  const status = addPop.querySelector("input[name=apst]:checked")?.value || "read";
  addPop.hidden = true;
  addPaper(b.dataset.path, status);
});
async function addPaper(path, status) {
  const name = path.split("/").pop().replace(/\.pdf$/i, "");
  toast(`<span class="spin"></span> <b>${esc(name)}</b> — Opus가 읽고 비교하는 중…`, 0);
  const res = await fetch("/api/map/add", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, status }) });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    return toast(`추가 실패: ${esc(j.error || res.status)}`, 6000);
  }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = "", t0 = Date.now();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let k;
    while ((k = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, k); buf = buf.slice(k + 1);
      if (line.startsWith("PROGRESS")) toast(`<span class="spin"></span> <b>${esc(name)}</b> — 작성 중 ${line.split(" ")[1]}자 · ${Math.round((Date.now() - t0) / 1000)}s`, 0);
      else if (line.startsWith("STATUS")) toast(`<span class="spin"></span> ${esc(line.slice(7))}`, 0);
      else if (line.startsWith("ERROR")) return toast(`추가 실패: ${esc(line.slice(6))}`, 8000);
      else if (line.startsWith("RESULT")) {
        const { id } = JSON.parse(line.slice(7));
        await load();
        toast(`<b>${esc(M.byId[id]?.short || name)}</b> 추가 완료 — 공통점·차이점에도 반영됐어요`, 5000);
        if (M.open) goKey("p:" + id);
      }
    }
  }
}

// ---------------------------------------------------------------- keys / resize
window.addEventListener("keydown", (e) => {
  if (!M.open || e.target.closest?.("input, textarea")) return;
  const k = e.key;
  if (!light.hidden) {
    if (k === "Escape") closeLight();
    else if (k === "ArrowRight") openLight(LB.p, LB.i + 1);
    else if (k === "ArrowLeft") openLight(LB.p, LB.i - 1);
    else return;
  } else if (k === "ArrowRight" || k === " " || k === "PageDown") goStep(M.step + 1);
  else if (k === "ArrowLeft" || k === "PageUp") goStep(M.step - 1);
  else if (k === "Escape") { if (!addPop.hidden) addPop.hidden = true; else if (M.sticky) toggleSticky(null); else goStep(0); }
  else if (k === "Home") goStep(0);
  else if ((k === "Enter") && M.steps[M.step]?.key.startsWith("p:")) openLight(M.byId[M.steps[M.step].key.slice(2)], 0);
  else return;
  e.preventDefault();
  e.stopPropagation();
}, true);
window.addEventListener("resize", () => { if (M.open) apply(); });

if (store.get("mapOpen", false)) openMap();
