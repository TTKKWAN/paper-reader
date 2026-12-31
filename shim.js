// GitHub Pages build of Paper Reader: answers the local server's /api/* calls from static files.
// Notes, highlights and quiz answers stay in this browser (localStorage); nothing is uploaded.
// Questions are answered only in a browser paired with the owner's Mac (http://127.0.0.1:8765/pair);
// this file holds no key. Everyone else gets a claude.ai link and nothing is sent to 127.0.0.1.
(() => {
  const BASE = new URL(".", document.baseURI).href;
  const real = window.fetch.bind(window);
  const NOTE = "pr-notes:", STATUS = "pr-map-status";
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
  const slug = (p) => p.replace(/\.pdf$/i, "").replaceAll("/", "__").replaceAll(" ", "_");
  const get = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  let papersP;
  const papers = () => (papersP ||= real(BASE + "data/papers.json", { cache: "no-cache" }).then((r) => r.json()));
  let byPath = {};
  papers().then((l) => (byPath = Object.fromEntries(l.map((p) => [p.path, p]))));
  const enc = (p) => p.split("/").map(encodeURIComponent).join("/");

  window.PRWEB = {
    pdf: (path) => { const p = byPath[path]; return p?.remote ? "https://arxiv.org/pdf/" + p.arxiv : BASE + "pdf/" + enc(path); },
    fig: (path, id) => `${BASE}figs/${encodeURIComponent(slug(path))}__${id.replace(/[^A-Za-z0-9_-]/g, "")}.png`,
  };

  const PAIR = "pr-pair";
  const pair = new URLSearchParams(location.hash.slice(1));
  if (pair.get("pair")) {
    history.replaceState(null, "", location.pathname);
    const port = +(pair.get("port") || 8765);
    if (/^[\w-]{40,}$/.test(pair.get("pair")) && port > 1023 && port < 65536 && confirm("이 브라우저를 이 Mac의 Claude와 연결할까요?"))
      localStorage.setItem(PAIR, JSON.stringify({ key: pair.get("pair"), port }));
  }
  const WHY = { key: "연결 키가 맞지 않습니다. Mac에서 다시 연결해 주세요.", quota: "한 시간 질문 한도를 넘었습니다.", busy: "다른 답변을 만드는 중입니다. 잠시 뒤 다시 물어보세요.", "paper not found": "이 Mac에 이 논문 파일이 없습니다." };
  async function answer(b, signal) {
    const p = get(PAIR, null);
    if (!p) return new Response(askLink(b));
    let why;
    try {
      const r = await real(`http://127.0.0.1:${p.port}/api/ask`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Reader-Key": p.key }, body: JSON.stringify(b),
        signal, credentials: "omit", referrerPolicy: "no-referrer", targetAddressSpace: "loopback",
      });
      if (r.ok) return r;
      const e = (await r.json().catch(() => ({}))).error;
      why = WHY[e] || `서버 오류 (${r.status})`;
    } catch (e) {
      if (e.name === "AbortError") throw e;
      why = "이 Mac의 Paper Reader 서버에 연결하지 못했습니다. 서버가 켜져 있는지, Chrome에서 로컬 네트워크 접근을 허용했는지 확인하세요.";
    }
    return new Response(askLink(b, why));
  }

  function askLink(b, why = "웹 버전은 답을 바로 만들지 못합니다.") {
    const p = byPath[b.path] || {};
    const last = b.quiz ? `질문: ${b.quiz.question}\n내 답: ${b.quiz.answer}\n이 답에 피드백을 줘.`
      : b.question || (b.figure ? `${b.figure.label}을(를) 풀어서 설명해줘.`
        : { translate: "한국어로 번역해줘.", simple: "쉽게 설명해줘.", math: "수식을 풀어서 설명해줘.", critique: "비판적으로 검토해줘." }[b.mode] || "설명해줘.");
    const where = b.figure ? `${b.figure.label} (p.${b.figure.page})` : b.text ? `p.${b.page ?? "?"} 발췌:\n"${b.text.slice(0, 3000)}"` : "";
    const q = `논문: ${p.name || b.path}${p.arxiv ? ` https://arxiv.org/abs/${p.arxiv}` : ""}\n${where}\n\n${last} 한국어로 답해줘.`;
    const url = "https://claude.ai/new?q=" + encodeURIComponent(q).replace(/[()']/g, (c) => "%" + c.charCodeAt(0).toString(16));
    const head = b.title ? `[[제목: ${(b.question || b.figure?.label || b.text || "질문").replace(/[\[\]\n]/g, " ").trim().slice(0, 16)}]]\n` : "";
    return head + `${why} 아래를 누르면 이 내용이 채워진 새 대화가 열립니다.\n\n[Claude에서 물어보기 ↗](${url})`;
  }

  window.fetch = async (input, init) => {
    const u = typeof input === "string" ? input : input.url;
    if (!u.startsWith("/api/")) return real(input, init);
    const url = new URL(u, location.origin), path = url.searchParams.get("path") || "";
    const body = init?.body ? JSON.parse(init.body) : {};
    const file = async (f, d) => { const r = await real(BASE + f, { cache: "no-cache" }); return r.ok ? r : json(d); };
    switch (url.pathname) {
      case "/api/papers": return json(await papers());
      case "/api/annotations": await papers(); return byPath[path]?.hasQuiz ? file(`data/annotations/${encodeURIComponent(slug(path))}.json`, null) : json(null);
      case "/api/figures": return file(`data/figures/${encodeURIComponent(slug(path))}.json`, { pages: {}, sizes: {} });
      case "/api/notes":
        if (init?.method === "POST") {
          try { localStorage.setItem(NOTE + body.path, JSON.stringify(body.notes)); }
          catch { alert("브라우저 저장 공간이 부족해 메모를 저장하지 못했습니다."); return json({ error: "quota" }, 507); }
          return json({ ok: true });
        }
        return json(get(NOTE + path, []));
      case "/api/map": {
        const m = await (await file("data/map.json", {})).json(), st = get(STATUS, {});
        for (const p of m.papers || []) {
          const n = get(NOTE + p.path, {});
          if (st[p.id]) p.status = st[p.id];
          p.stats = { threads: n.threads?.length || 0, marks: n.marks?.length || 0, quiz: Object.keys(n.quiz || {}).length, hasQuiz: !!byPath[p.path]?.hasQuiz };
        }
        return json(m);
      }
      case "/api/map/patch": localStorage.setItem(STATUS, JSON.stringify({ ...get(STATUS, {}), [body.id]: body.status })); return json({ ok: true });
      case "/api/ask": return answer(body, init.signal);
      default: return json({ error: "웹 버전에서는 지원하지 않는 기능입니다" }, 501);
    }
  };

  // ---- notes backup (this browser only) + licence line
  addEventListener("DOMContentLoaded", () => {
    const foot = document.createElement("div");
    foot.className = "web-foot";
    foot.innerHTML = `<div><button data-a="out">메모 내보내기</button><button data-a="in">메모 가져오기</button></div>
      <p>메모와 답안은 이 브라우저에만 저장됩니다. 한글본은 비공식 번역이며 CC 라이선스 논문만 올립니다. <a href="LICENSES.html">출처·라이선스</a></p>`;
    document.querySelector("#library").append(foot);
    if (get(PAIR, null)) {
      document.body.classList.add("paired");
      const d = document.createElement("div");
      d.className = "pair";
      d.innerHTML = `<span>● 이 Mac의 Claude와 연결됨</span> <button>연결 해제</button>`;
      d.querySelector("button").onclick = () => { localStorage.removeItem(PAIR); location.reload(); };
      foot.prepend(d);
    }
    foot.querySelector('[data-a="out"]').onclick = () => {
      const o = {};
      for (const k of Object.keys(localStorage)) if (k.startsWith(NOTE)) o[k.slice(NOTE.length)] = get(k);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([JSON.stringify(o)], { type: "application/json" }));
      a.download = "paper-reader-notes.json";
      a.click();
    };
    foot.querySelector('[data-a="in"]').onclick = () => {
      const i = Object.assign(document.createElement("input"), { type: "file", accept: ".json" });
      i.onchange = async () => {
        let o;
        try { o = JSON.parse(await i.files[0].text()); } catch { return alert("JSON 파일이 아닙니다."); }
        const ks = Object.keys(o), dup = ks.filter((k) => localStorage.getItem(NOTE + k));
        if (dup.length && !confirm(`이 브라우저에 이미 메모가 있는 논문 ${dup.length}편은 파일 내용으로 바뀝니다. 계속할까요?`)) return;
        for (const k of ks) localStorage.setItem(NOTE + k, JSON.stringify(o[k]));
        location.reload();
      };
      i.click();
    };
  });
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.('a[href^="https://claude.ai/"]');
    if (a) { a.target = "_blank"; a.rel = "noopener"; }
  }, true);
})();
