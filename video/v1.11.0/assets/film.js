/* 영상의 공용 엔진. 모든 그림은 시각 t 하나로 정해진다(같은 t 면 같은 그림). */
(() => {
  if (window.FILM) return;
  const D = window.FILM_DATA;
  const C = { G: '#D9DADB', K: '#0D0D0D', Y: '#EAFF00', P: '#FFFFFF', M: '#5A5B5C' };
  const W = 1920, H = 1080;
  const disp = (px, w = 900) => `${w} ${px}px Wanted`;
  const mono = (px) => `400 ${px}px D2Mono`;

  // ── 셈 ─────────────────────────────────────────────
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const lerp = (a, b, u) => a + (b - a) * u;
  const prog = (t, a, b) => clamp((t - a) / (b - a));
  const E = {
    out3: (u) => 1 - (1 - u) ** 3, out5: (u) => 1 - (1 - u) ** 5, in3: (u) => u ** 3, in2: (u) => u * u,
    io2: (u) => (u < .5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2), io3: (u) => (u < .5 ? 4 * u ** 3 : 1 - (-2 * u + 2) ** 3 / 2),
    expo: (u) => (u >= 1 ? 1 : 1 - 2 ** (-10 * u)), back: (u, s = 1.5) => 1 + (s + 1) * (u - 1) ** 3 + s * (u - 1) ** 2,
  };
  const rng = (seed) => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let r = Math.imul(seed ^ seed >>> 15, 1 | seed); r = r + Math.imul(r ^ r >>> 7, 61 | r) ^ r; return ((r ^ r >>> 14) >>> 0) / 4294967296; };
  const num = (v) => Math.round(v).toLocaleString('en-US');

  // ── 글꼴이 온 뒤에 그린다 ───────────────────────────
  const F = { C, W, H, D, disp, mono, clamp, lerp, prog, E, rng, num, ok: false };
  const text = '가나다 금요일에는 배포 1.11.0 ABC abc 0123456789';
  F.ready = Promise.all([500, 600, 800, 900, 1000].map((w) => document.fonts.load(`${w} 100px Wanted`, text)).concat(document.fonts.load('400 40px D2Mono', text))).then(() => { F.ok = true; });
  window.__hf = window.__hf || {};
  (window.__hf.buildReady = window.__hf.buildReady || {}).filmFonts = F.ready;

  /** 장면 하나: 캔버스와 타임라인을 묶는다. draw(ctx, t) 는 t 만 본다. */
  F.scene = (id, dur, draw, build) => {
    const cv = document.getElementById(`${id}-cv`), ctx = cv.getContext('2d'), clk = { t: 0 };
    const paint = () => { if (F.ok) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; draw(ctx, clk.t); } };
    const tl = gsap.timeline({ paused: true });
    tl.to(clk, { t: dur, duration: dur, ease: 'none', onUpdate: paint }, 0);
    if (build) build(tl);
    window.__timelines = window.__timelines || {}; window.__timelines[id] = tl;
    F.ready.then(paint);
  };
  /** 셔터가 열린 동안의 여러 순간을 평균 낸다(움직임 번짐). */
  const off = document.createElement('canvas'); off.width = W; off.height = H; const octx = off.getContext('2d');
  F.blur = (ctx, t, n, shutter, fn) => {
    if (n <= 1) return fn(ctx, t);
    for (let i = 0; i < n; i++) {
      octx.setTransform(1, 0, 0, 1, 0, 0); octx.globalAlpha = 1; fn(octx, t + shutter * (i / (n - 1) - .5));
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1 / (i + 1); ctx.drawImage(off, 0, 0);
    }
    ctx.globalAlpha = 1;
  };

  // ── 형광펜 자국과 형광펜 ───────────────────────────
  /** (x, y) 에서 폭 w, 높이 h 의 자국. p 만큼 그었다. */
  F.stroke = (ctx, x, y, w, h, p, seed = 7) => {
    if (p <= 0) return;
    const r = rng(seed), n = 26, x0 = x - h * .12, x1 = x0 + (w + h * .24) * p, top = [], bot = [];
    for (let i = 0; i <= n; i++) { const u = i / n; top.push([lerp(x0, x1, u), y + (r() - .5) * h * .05 - u * h * .035]); bot.push([lerp(x0, x1, u), y + h + (r() - .5) * h * .05 - u * h * .035]); }
    ctx.fillStyle = C.Y; ctx.beginPath(); ctx.moveTo(x0 - h * .03, y + h * .5);
    top.forEach((q) => ctx.lineTo(...q)); ctx.lineTo(x1 + h * .06, y + h * .22); ctx.lineTo(x1 - h * .02, y + h * .55); ctx.lineTo(x1 + h * .04, y + h * .86);
    bot.reverse().forEach((q) => ctx.lineTo(...q)); ctx.closePath(); ctx.fill();
  };
  /** 촉이 (x, y) 에 닿은 형광펜. a 는 몸통 방향(라디안), cap 은 뚜껑이 끼워진 정도(0~1, 없으면 null). edge 는 노란 바탕에서 몸통의 테두리. */
  F.pen = (ctx, x, y, s, a, cap = null, shadow = 1, edge = false) => {
    ctx.save(); ctx.translate(x, y); ctx.rotate(a); ctx.scale(s, s);
    if (shadow > 0) {
      ctx.save(); ctx.globalAlpha *= .2 * shadow; ctx.filter = 'blur(14px)'; ctx.fillStyle = C.K; ctx.beginPath(); ctx.roundRect(40, -20 + 34, 690, 100, 40); ctx.fill(); ctx.restore();
    }
    const poly = (c, ...p) => { ctx.fillStyle = c; ctx.beginPath(); p.forEach((q, i) => (i ? ctx.lineTo(...q) : ctx.moveTo(...q))); ctx.closePath(); ctx.fill(); };
    poly('#C9DB00', [0, -6], [4, 18], [58, 24], [58, -24]); poly(C.Y, [0, -6], [2, 8], [58, 10], [58, -24]);
    if (edge) { ctx.strokeStyle = C.K; ctx.lineWidth = 5; ctx.lineJoin = 'round'; ctx.beginPath(); ctx.moveTo(58, -24); ctx.lineTo(0, -6); ctx.lineTo(4, 18); ctx.lineTo(58, 24); ctx.stroke(); ctx.strokeRect(158, -54, 470, 108); }
    poly('#2A2B2C', [54, -27], [128, -46], [128, 46], [54, 27]); poly('#3B3C3D', [54, -27], [128, -46], [128, -18], [54, -10]);
    ctx.fillStyle = C.K; ctx.fillRect(126, -50, 34, 100);
    ctx.fillStyle = C.Y; ctx.fillRect(158, -56, 470, 112); ctx.fillStyle = 'rgba(255,255,255,.55)'; ctx.fillRect(158, -40, 470, 14); ctx.fillStyle = 'rgba(13,13,13,.1)'; ctx.fillRect(158, 30, 470, 26);
    ctx.fillStyle = C.K; ctx.font = disp(52, 900); ctx.textBaseline = 'middle'; ctx.textAlign = 'center'; ctx.save(); ctx.translate(393, 6); if (Math.cos(a) < 0) ctx.rotate(Math.PI); ctx.fillText('memory-bank', 0, 0); ctx.restore(); ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = C.K; ctx.beginPath(); ctx.roundRect(626, -56, 84, 112, [0, 34, 34, 0]); ctx.fill();
    if (cap !== null) { const g = (1 - cap) * -520; ctx.fillStyle = C.K; ctx.beginPath(); ctx.roundRect(-26 + g, -60, 200, 120, [40, 8, 8, 40]); ctx.fill(); ctx.fillStyle = '#3B3C3D'; ctx.fillRect(-4 + g, -42, 170, 12); ctx.fillStyle = C.Y; ctx.fillRect(140 + g, -60, 12, 120); }
    ctx.restore();
  };

  // ── 대화의 벽: 문답 2,214건 ─────────────────────────
  const P = { w: 600, h: 580, cw: 640, ch: 620, cols: 62, rows: 36, n: 2214, x: 44, fs: 22, lh: 37, tw: 512 };
  const HERO = { c: 39, r: 13 };
  let pages, hero;
  const m = document.createElement('canvas').getContext('2d');
  const wrap = (s, font, max) => {
    m.font = font; const out = []; let cur = '';
    for (const word of s.split(' ')) { const next = cur ? `${cur} ${word}` : word; if (m.measureText(next).width > max && cur) { out.push(cur); cur = word; } else cur = next; }
    if (cur) out.push(cur);
    return out.map((l) => ({ s: l, w: m.measureText(l).width }));
  };
  const layout = () => {
    if (pages) return;
    const q = disp(P.fs, 800), a = disp(P.fs, 500);
    const blocks = D.convs.map(([x, y]) => [...wrap(x, q, P.tw).map((l, i) => ({ ...l, b: 1, gap: i ? 0 : 1 })), ...y.split('\n\n').flatMap((s) => wrap(s, a, P.tw).map((l, i) => ({ ...l, b: 0, gap: i ? 0 : 1 })))]);
    const r = rng(5), place = (ls) => { let y = 58; const out = []; for (const l of ls) { if (l.gap && out.length) y += 15; if (y > P.h - 26) break; out.push({ ...l, y }); y += P.lh; } return out; };
    pages = Array.from({ length: 60 }, () => { const ls = []; while (ls.length < 15) ls.push(...blocks[Math.floor(r() * blocks.length)]); return place(ls); });
    const [, p2, p3, p4, p5] = D.heroA.split('\n\n');
    const para = (s) => wrap(s, a, P.tw).map((l, i) => ({ ...l, b: 0, gap: i ? 0 : 1 }));
    const top = para(p2); hero = place([...top, { s: p3, w: 0, b: 0, gap: 1, hero: 1 }, ...para(p4), ...para(p5)]);
    const h = hero.find((l) => l.hero); m.font = disp(P.fs, 800); h.w = m.measureText(h.s).width;
    F.heroAt = { x: HERO.c * P.cw + P.x, y: HERO.r * P.ch + h.y, w: h.w };
  };
  /** cam: 화면 가운데가 보는 곳과 배율. mark: 형광 자국 정도, glow: 그 장이 노랗게 보이는 정도, dim: 글줄의 진하기. */
  F.wall = (ctx, cam, { mark = 0, glow = 0, dim = 1, ground = C.G } = {}) => {
    layout();
    const { s } = cam, x0 = cam.cx - W / 2 / s, y0 = cam.cy - H / 2 / s;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = ground; ctx.fillRect(0, 0, W, H); ctx.setTransform(s, 0, 0, s, -x0 * s, -y0 * s);
    const c0 = Math.max(0, Math.floor(x0 / P.cw)), c1 = Math.min(P.cols - 1, Math.floor((x0 + W / s) / P.cw)), r0 = Math.max(0, Math.floor(y0 / P.ch)), r1 = Math.min(P.rows - 1, Math.floor((y0 + H / s) / P.ch));
    const px = P.fs * s, letters = clamp((px - 6) / 4), bars = 1 - letters;
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
      const i = r * P.cols + c; if (i >= P.n) continue;
      const isHero = c === HERO.c && r === HERO.r, X = c * P.cw, Y = r * P.ch, ls = isHero ? hero : pages[(i * 37 + r * 11) % pages.length];
      ctx.fillStyle = C.P; ctx.fillRect(X, Y, P.w, P.h);
      if (isHero && glow > 0) { ctx.globalAlpha = glow; ctx.fillStyle = C.Y; ctx.fillRect(X, Y, P.w, P.h); ctx.globalAlpha = 1; }
      if (isHero && mark > 0) { const h = hero.find((l) => l.hero); F.stroke(ctx, X + P.x, Y + h.y - P.fs * .98, h.w, P.fs * 1.32, mark); }
      for (const l of ls) {
        if (letters > 0) { ctx.globalAlpha = letters * (l.hero ? 1 : dim); ctx.fillStyle = l.hero ? C.K : l.b ? '#2A2B2C' : '#6A6B6C'; ctx.font = disp(P.fs, l.hero ? 800 : l.b ? 800 : 500); ctx.fillText(l.s, X + P.x, Y + l.y); }
        if (bars > 0) { ctx.globalAlpha = bars * dim * (l.b ? .85 : .5); ctx.fillStyle = C.K; ctx.fillRect(X + P.x, Y + l.y - P.fs * .74, l.w, P.fs * .74); }
      }
      ctx.globalAlpha = 1;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  };
  /** 한 점을 화면의 한 자리에서 다른 자리로 옮기며 배율을 지수로 바꾸는 카메라. */
  F.zoom = (u, pt, s0, s1, p0, p1) => { const s = s0 * (s1 / s0) ** u, k = s0 === s1 ? u : (1 / s - 1 / s0) / (1 / s1 - 1 / s0), v = lerp(u, k, .35); const px = lerp(p0[0], p1[0], v), py = lerp(p0[1], p1[1], v); return { s, cx: pt[0] - (px - W / 2) / s, cy: pt[1] - (py - H / 2) / s }; };
  F.wallNear = () => { layout(); return { pt: [F.heroAt.x + F.heroAt.w / 2, F.heroAt.y - 8], s: 1640 / F.heroAt.w }; };
  F.wallFar = () => { const s = .0476, x = F.heroAt.x + F.heroAt.w / 2, y = F.heroAt.y - 8; return { s, at: [W / 2 + (x - P.cols * P.cw / 2 + 20) * s, H / 2 + (y - P.rows * P.ch / 2 + 20) * s] }; };

  // ── 검색 결과 한 장(실제 출력)과 그 100장 ─────────────
  const cols = (s) => [...s].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2E7F ? 2 : 1), 0);
  const fold = (line, max, keep) => { // 고정폭 화면의 폭에 맞춰 접는다. 줄 앞의 빈칸은 이어진 줄에도 둔다
    const pad = line.match(/^ */)[0], body = keep ? line.trim().replace(keep, keep.replaceAll(' ', '\u00A0')) : line.trim(), out = []; let cur = '';
    for (const w of body.split(' ')) { const n = cur ? `${cur} ${w}` : w; if (cols(pad + n) > max && cur) { out.push(pad + cur); cur = w; } else cur = n; }
    out.push(pad + cur); return out.map((l) => l.replaceAll('\u00A0', ' '));
  };
  const SH = { fs: 38, lh: 57, x: 120, y: 168, max: 88 };
  const sheets = {};
  F.sheetLines = (v) => (sheets[v] ||= D[v].flatMap((l) => (l ? fold(l, SH.max, D.hero) : [''])));
  F.heroIn = (v) => { const ls = F.sheetLines(v), i = ls.findIndex((l) => l.includes(D.hero)); if (i < 0) return null; const before = ls[i].slice(0, ls[i].indexOf(D.hero)); return { x: SH.x + cols(before) * SH.fs / 2, y: SH.y + i * SH.lh - SH.fs * 1.0, w: cols(D.hero) * SH.fs / 2, h: SH.fs * 1.4 }; };
  /** 결과 한 장을 제 좌표(1920×1080)에 그린다. ink 는 글자색, letters 는 글자가 보이는 정도. */
  F.sheet = (ctx, v, { paper = C.P, ink = C.K, letters = 1, bars = 0, barInk = '#9FA1A3' } = {}) => {
    ctx.fillStyle = paper; ctx.fillRect(0, 0, W, H); const ls = F.sheetLines(v), a = ctx.globalAlpha;
    ls.forEach((l, i) => {
      if (!l.trim()) return; const y = SH.y + i * SH.lh; if (y > H - 20) return; const pad = l.match(/^ */)[0].length;
      if (letters > 0) { ctx.globalAlpha = a * letters; ctx.fillStyle = /^\d+\. |^Found/.test(l) ? ink : ink; ctx.font = mono(SH.fs); let x = SH.x + pad * SH.fs / 2; for (const ch of l.trim()) { ctx.fillText(ch, x, y); x += (ch.charCodeAt(0) > 0x2E7F ? 1 : .5) * SH.fs; } }
      if (bars > 0) { ctx.globalAlpha = a * bars; ctx.fillStyle = barInk; ctx.fillRect(SH.x + pad * SH.fs / 2, y - SH.fs * .8, cols(l.trim()) * SH.fs / 2, SH.fs * .8); }
    }); ctx.globalAlpha = a;
  };
  const GR = { cw: 2060, ch: 1200, hero: 46 };
  const orderOf = (() => { const r = rng(12), a = Array.from({ length: 100 }, (_, i) => i).filter((i) => i !== GR.hero); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; })();
  F.lit4 = new Set(orderOf.slice(0, 4)); F.lit78 = new Set([...orderOf.slice(0, 77), GR.hero]);
  F.grid = GR; F.gridAt = { x: 704, y: 204, s: 1120 / (GR.cw * 10 - 140) };
  F.gridHero = [(GR.hero % 10) * GR.cw + W / 2, Math.floor(GR.hero / 10) * GR.ch + H / 2];
  F.gridEnd = () => { const g = F.gridAt; return { s: g.s, at: [g.x + F.gridHero[0] * g.s, g.y + F.gridHero[1] * g.s] }; };

  // ── 코드의 모든 줄 ─────────────────────────────────
  const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const CODE = { rows: D.code.rows, em: 1, lh: 1.35, cw: 42, old: bytes(D.code.old), neu: bytes(D.code.new) };
  F.code = CODE;
  F.codeFar = W / (62 * CODE.cw);
  /** 코드의 벽. 단위는 글자 크기(em). part 는 그리는 열의 범위. */
  F.codeWall = (ctx, which, cam, { ink = '#B9BBBD', alpha = 1, from = 0, to = 62 } = {}) => {
    const b = CODE[which], n = b.length / 2, { s } = cam, x0 = cam.cx - W / 2 / s, y0 = cam.cy - H / 2 / s, px = s, letters = which === 'old' ? clamp((px - 7) / 4) : 0;
    const c0 = Math.max(from, Math.floor(x0 / CODE.cw)), c1 = Math.min(to - 1, Math.floor((x0 + W / s) / CODE.cw)), r0 = Math.max(0, Math.floor(y0 / CODE.lh) - 1), r1 = Math.min(CODE.rows - 1, Math.ceil((y0 + H / s) / CODE.lh));
    ctx.fillStyle = ink; const h = Math.max(.62 * s, .62);
    for (let c = c0; c <= c1; c++) for (let r = r0; r <= r1; r++) {
      const i = c * CODE.rows + r; if (i >= n) break; const X = (c * CODE.cw - x0) * s, Y = (r * CODE.lh - y0) * s, ind = b[2 * i], len = Math.min(b[2 * i + 1], 80 - Math.min(ind, 78)), t = letters > 0 ? D.code.text[i] : undefined;
      if (t !== undefined) { ctx.globalAlpha = alpha * letters; ctx.font = mono(s); ctx.fillText(t.slice(0, 80), X, Y + s); }
      const k = t !== undefined ? 1 - letters : 1; if (k > 0) { ctx.globalAlpha = alpha * k * .82; ctx.fillRect(X + ind * .5 * s, Y + .3 * s, len * .5 * s, h); }
    }
    ctx.globalAlpha = 1;
  };
  /** 코드 절반이 사라진 자리의 글. t 는 5장면의 시각, dx 는 옆으로 밀린 정도. */
  F.half = (ctx, t, dx = 0) => {
    ctx.save(); ctx.translate(dx, 0); ctx.fillStyle = C.K; ctx.font = disp(52, 800); ctx.fillText('1.11.0의 코드', 1046, 372); ctx.font = disp(180, 1000); ctx.fillText('33,875줄', 1036, 548);
    if (t > 5.15) { ctx.font = disp(78, 900); F.stroke(ctx, 1042 + ctx.measureText('쓰던 도구 11개는 ').width * .945, 661, ctx.measureText('그대로').width * .955, 87, E.out3(prog(t, 5.15, 5.42)), 5); }
    const n = Math.round(311 * prog(t, 5.75, 7.35)); ctx.fillStyle = C.K; for (let i = 0; i < n; i++) ctx.fillRect(1048 + (i % 104) * 7.5, 962 + Math.floor(i / 104) * 28, 4, 21);
    ctx.restore();
  };
  window.FILM = F;
})();
