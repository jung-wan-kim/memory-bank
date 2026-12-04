/**
 * app.js — Memory Bank Knowledge Galaxy 렌더 & 탐색 엔진
 *
 * - 고정형 좌측 사이드바 (도메인/카테고리 · 프로젝트 · 검색결과 3탭, 선택 시 자동 닫힘 없음, 스크롤·펼침 상태 유지)
 * - 실시간 WebGL 노드·엣지 필터링 (다중 도메인, 다중 카테고리, 프로젝트, Fact 유형, 관계보유 여부, 한·영 통합 검색)
 * - 한·영 원문 + 도메인 + 카테고리 + 프로젝트 + 태그 다중 키워드(AND) 검색 및 하이라이트 결과 리스트
 * - 비차단 우측 상세 패널 (3D 회전·줌 및 좌측 메뉴 동시 조작 가능)
 */
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const fmt = (n) => (n == null ? '–' : n.toLocaleString('en-US'));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const escReg = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const REL_COLORS = ['#4ade80', '#35e0c2', '#f5b74e', '#ff5c7f']; // SUPPORTS INFLUENCES SUPERSEDES CONTRADICTS
  const hexToRGB = (h) => {
    const n = parseInt(h.slice(1), 16);
    return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  };

  let DATA = null;
  let scene, camera, renderer, controls, raycaster;
  let factPoints = null;
  let visAttr = null;              // BufferAttribute (per-fact visibility/boost)
  let visibleMask = null;          // Uint8Array(F): 1 = 현재 필터 통과
  let edgeLines = [];              // [THREE.LineSegments] × 4
  let relBuckets = [[], [], [], []]; // 타입별 원본 [s, t, s, t...]
  let selEdges = null;
  let factPos = null;
  let domCenters = [];
  let catCenters = new Map();      // catIdx → {x,y,z,count}
  let searchCorpus = [];           // factIdx → 소문자 통합 검색 문자열
  let factRels = null;

  const relOn = [false, false, true, true];
  let showLabels = true;
  let hovered = -1;
  const mouse = new THREE.Vector2(-2, -2);
  const labelEls = [];
  let filteredDomCounts = [];
  let rayDirty = false, lastRayAt = 0;
  const RAY_INTERVAL_MS = 120;
  const _labelV = new THREE.Vector3();
  const GALAXY_R = 420;

  // ── 통합 UI & 필터 상태 (좌측 메뉴 유지 불변) ──
  const state = {
    menuOpen: true,
    mpTab: 'domains',             // 'domains' | 'projects' | 'results'
    mpFilterText: '',             // 좌측 목록 내 빠른 찾기 검색어
    query: '',                    // 상단 한·영 Fact 통합 검색어
    selectedDomains: new Set(),   // Set<domIdx>
    selectedCats: new Set(),      // Set<catIdx>
    selectedProjects: new Set(),  // Set<projIdx>
    selectedKinds: new Set(),     // Set<kindName>
    connectedOnly: false,         // 관계(Edge) ≥ 1 인 노드만
    ghostMode: false,             // false=비매칭 완전 숨김, true=흐린 배경 유지
    openDomains: new Set([0, 1]), // 펼쳐진 도메인 아코디언 상태 유지
    catShowLimit: new Map(),      // 도메인별 카테고리 표시 상한
    searchResults: [],            // 현재 필터+검색어 통과 결과 인덱스 (랭킹순)
    globalQueryMatches: 0,        // 필터 무시 시 검색어 자체 일치 수
    selectedFactIdx: -1,          // 현재 우측 상세 패널에 열린 factIdx
  };

  fetch('data.json?t=' + Date.now())
    .then((r) => r.json())
    .then((d) => { DATA = normalizeData(d); init(); })
    .catch((e) => { $('#boot').innerHTML = '<div class="bl" style="color:#ff5c7f">로드 실패</div><div class="bs">' + esc(e.message) + '</div>'; });

  // 구버전 4-튜플 data.json 과 신버전 9-튜플 모두 호환
  function normalizeData(d) {
    if (!d.kinds) d.kinds = [{ name: 'decision', facts: 0 }, { name: 'pattern', facts: 0 }, { name: 'constraint', facts: 0 }, { name: 'preference', facts: 0 }, { name: 'knowledge', facts: d.facts.length }];
    if (!d.projects) d.projects = [{ name: 'Global (전역)', facts: d.facts.length }];
    return d;
  }

  function factKindName(f) {
    const ki = f[5];
    return (ki != null && DATA.kinds[ki]) ? DATA.kinds[ki].name : 'knowledge';
  }
  function factProjName(f) {
    const pi = f[6];
    return (pi != null && DATA.projects[pi]) ? DATA.projects[pi].name : 'Global (전역)';
  }

  function init() {
    const F = DATA.facts.length;
    visibleMask = new Uint8Array(F);
    visibleMask.fill(1);
    filteredDomCounts = DATA.domains.map((d) => d.facts);

    buildSearchCorpus();
    buildHeader();
    buildScene();
    computeLayout();
    buildFactPoints();
    buildEdges();
    buildLabels();
    buildAdjacency();
    prepareDomainBrowserData();
    wireEvents();
    applyFilters({ fly: false });
    animate();
    setTimeout(() => $('#boot').classList.add('hide'), 280);
  }

  // ── 한·영 원문 + 도메인 + 카테고리 + 프로젝트 + 유형 + 태그 통합 검색 코퍼스 ──
  function buildSearchCorpus() {
    const F = DATA.facts.length;
    searchCorpus = new Array(F);
    for (let i = 0; i < F; i++) {
      const f = DATA.facts[i];
      const dName = DATA.domains[f[0]] ? DATA.domains[f[0]].name : '';
      const cName = DATA.cats[f[1]] ? DATA.cats[f[1]].name : '';
      const primary = f[2] || '';
      const altEn = f[4] || '';
      const kind = factKindName(f);
      const proj = factProjName(f);
      const tags = f[8] || '';
      searchCorpus[i] = (primary + '\n' + altEn + '\n' + dName + ' ' + cName + ' ' + proj + ' ' + kind + ' ' + tags).toLowerCase();
    }
  }

  // ── 상단 도메인 빠른 탭 (전체 + 상위 8개 도메인) ──
  function buildHeader() {
    renderTopTabs();
    $('#stDomains').textContent = fmt(DATA.meta.domains);
    $('#ftMeta').textContent = new Date(DATA.meta.generated).toISOString().slice(0, 10) + ' · ' + fmt(DATA.meta.facts) + ' facts · ' + fmt(DATA.meta.projects || DATA.projects.length) + ' projects';
    // 유형 버튼에 건수 툴팁 표기
    if (DATA.kinds) {
      const byName = new Map(DATA.kinds.map((k) => [k.name, k.facts]));
      $$('#kindGroup .kpill').forEach((btn) => {
        const cnt = byName.get(btn.dataset.kind);
        if (cnt != null) btn.title = `${btn.dataset.kind}: ${fmt(cnt)} facts`;
      });
    }
  }

  function renderTopTabs() {
    const tabs = $('#tabs');
    tabs.innerHTML = '';
    const allBtn = document.createElement('button');
    const noDomFilter = state.selectedDomains.size === 0 && state.selectedCats.size === 0;
    allBtn.className = 'tab' + (noDomFilter ? ' on' : '');
    allBtn.textContent = '전체 도메인';
    allBtn.onclick = () => {
      state.selectedDomains.clear();
      state.selectedCats.clear();
      applyFilters({ fly: true });
    };
    tabs.appendChild(allBtn);

    DATA.domains.slice(0, 8).forEach((d, i) => {
      const b = document.createElement('button');
      b.className = 'tab' + (state.selectedDomains.has(i) ? ' on' : '');
      b.innerHTML = '<span class="sw" style="background:' + d.hue + '"></span>' + esc(d.name);
      b.onclick = () => toggleDomainFilter(i, { fly: true });
      tabs.appendChild(b);
    });
  }

  // ── Three.js 씬 ─────────────────────────────
  function buildScene() {
    scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x000000, 0.00052);
    const st = $('#stage');
    camera = new THREE.PerspectiveCamera(58, st.clientWidth / st.clientHeight, 1, 6000);
    camera.position.set(0, 120, 920);
    const maxDpr = Math.min(devicePixelRatio, 2);
    renderer = new THREE.WebGLRenderer({ antialias: maxDpr <= 1.25, alpha: false, powerPreference: 'high-performance' });
    renderer.setPixelRatio(maxDpr);
    renderer.setSize(st.clientWidth, st.clientHeight);
    renderer.setClearColor(0x000000, 1);
    st.appendChild(renderer.domElement);

    controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.rotateSpeed = 0.6;
    controls.autoRotate = true;
    controls.autoRotateSpeed = 0.32;
    controls.minDistance = 45;
    controls.maxDistance = 2600;

    raycaster = new THREE.Raycaster();
    raycaster.params.Points = { threshold: 6.5 };

    window.addEventListener('resize', () => {
      camera.aspect = st.clientWidth / st.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(st.clientWidth, st.clientHeight);
      if (factPoints && factPoints.material.uniforms.uScale) {
        factPoints.material.uniforms.uScale.value = st.clientHeight * 0.5;
      }
    });
    renderer.domElement.addEventListener('pointermove', (e) => {
      const r = renderer.domElement.getBoundingClientRect();
      mouse.x = ((e.clientX - r.left) / r.width) * 2 - 1;
      mouse.y = -((e.clientY - r.top) / r.height) * 2 + 1;
      rayDirty = true;
    });
    let downX = 0, downY = 0;
    renderer.domElement.addEventListener('pointerdown', (e) => { downX = e.clientX; downY = e.clientY; });
    renderer.domElement.addEventListener('click', (e) => {
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) return; // 드래그 회전과 클릭 구분
      if (hovered >= 0 && visibleMask[hovered]) openPanel(hovered, { fly: false });
    });
    addStars();
  }

  function addStars() {
    const N = 1400, p = new Float32Array(N * 3), rng = mulberry32(7);
    for (let i = 0; i < N; i++) {
      const r = 2400 + rng() * 2200, th = rng() * Math.PI * 2, ph = Math.acos(rng() * 2 - 1);
      p[i * 3] = r * Math.sin(ph) * Math.cos(th);
      p[i * 3 + 1] = r * Math.sin(ph) * Math.sin(th);
      p[i * 3 + 2] = r * Math.cos(ph);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(p, 3));
    scene.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0x5b6472, size: 1.4, sizeAttenuation: false, transparent: true, opacity: 0.45 })));
  }

  // ── 레이아웃: 도메인 중심(fibonacci sphere) + 카테고리 서브클러스터 ──
  function computeLayout() {
    const D = DATA.domains.length, rng = mulberry32(42);
    const maxF = DATA.domains[0].facts || 1;
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < D; i++) {
      const y = 1 - (i / Math.max(1, D - 1)) * 2;
      const rad = Math.sqrt(Math.max(0, 1 - y * y));
      const th = golden * i;
      const scale = GALAXY_R * (0.62 + 0.5 * (DATA.domains[i].facts / maxF));
      domCenters.push({
        x: Math.cos(th) * rad * scale,
        y: y * scale * 0.82,
        z: Math.sin(th) * rad * scale,
        r: 34 + 66 * Math.sqrt(DATA.domains[i].facts / maxF),
      });
    }
    const catOff = new Map();
    const F = DATA.facts.length;
    factPos = new Float32Array(F * 3);
    for (let i = 0; i < F; i++) {
      const f = DATA.facts[i], dc = domCenters[f[0]] || domCenters[0], cat = f[1];
      let off = catOff.get(cat);
      if (!off) {
        const a = rng() * Math.PI * 2, b = rng() * Math.PI, m = dc.r * 0.5;
        off = [Math.cos(a) * Math.sin(b) * m, Math.cos(b) * m, Math.sin(a) * Math.sin(b) * m];
        catOff.set(cat, off);
      }
      const g1 = (rng() + rng() + rng() - 1.5) * dc.r * 0.42;
      const g2 = (rng() + rng() + rng() - 1.5) * dc.r * 0.42;
      const g3 = (rng() + rng() + rng() - 1.5) * dc.r * 0.42;
      const px = dc.x + off[0] + g1;
      const py = dc.y + off[1] + g2;
      const pz = dc.z + off[2] + g3;
      factPos[i * 3] = px;
      factPos[i * 3 + 1] = py;
      factPos[i * 3 + 2] = pz;

      let cc = catCenters.get(cat);
      if (!cc) { cc = { x: 0, y: 0, z: 0, count: 0 }; catCenters.set(cat, cc); }
      cc.x += px; cc.y += py; cc.z += pz; cc.count++;
    }
    catCenters.forEach((cc) => {
      if (cc.count > 0) { cc.x /= cc.count; cc.y /= cc.count; cc.z /= cc.count; }
    });
  }

  // ── fact 파티클 (vis 어트리뷰트로 실시간 숨김/흐리게/검색강조 제어) ──
  function buildFactPoints() {
    const F = DATA.facts.length;
    const col = new Float32Array(F * 3), size = new Float32Array(F), vis = new Float32Array(F);
    const domRGB = DATA.domains.map((d) => hexToRGB(d.hue));
    let maxDeg = 1;
    for (let i = 0; i < F; i++) maxDeg = Math.max(maxDeg, DATA.facts[i][3]);
    for (let i = 0; i < F; i++) {
      const f = DATA.facts[i], c = domRGB[f[0]] || [0.6, 0.6, 0.6];
      col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2];
      size[i] = 3.2 + 7.5 * Math.sqrt(f[3] / maxDeg);
      vis[i] = 1.0;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(factPos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('size', new THREE.BufferAttribute(size, 1));
    visAttr = new THREE.BufferAttribute(vis, 1);
    visAttr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('vis', visAttr);

    const mat = new THREE.ShaderMaterial({
      uniforms: { uScale: { value: renderer.getSize(new THREE.Vector2()).height * 0.5 } },
      vertexShader: `
        attribute float size;
        attribute vec3 color;
        attribute float vis;
        varying vec3 vColor;
        varying float vVis;
        uniform float uScale;
        void main(){
          vColor = color;
          vVis = vis;
          if (vis <= 0.001) {
            gl_PointSize = 0.0;
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          float boost = vis > 1.1 ? 1.42 : (vis < 0.2 ? 0.72 : 1.0);
          gl_PointSize = min(size * boost * (uScale / -mv.z), 30.0);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        varying vec3 vColor;
        varying float vVis;
        void main(){
          if (vVis <= 0.001) discard;
          vec2 uv = gl_PointCoord - 0.5;
          float d = length(uv);
          if (d > 0.5) discard;
          float alphaScale = vVis < 0.2 ? 0.09 : (vVis > 1.1 ? 1.0 : 0.92);
          float a = smoothstep(0.5, 0.12, d) * alphaScale;
          float core = smoothstep(0.34, 0.0, d) * (vVis > 1.1 ? 0.85 : 0.58);
          gl_FragColor = vec4(vColor + core, a);
        }`,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    factPoints = new THREE.Points(g, mat);
    factPoints.frustumCulled = false;
    scene.add(factPoints);
  }

  // ── 관계 엣지 (사전 버퍼 할당 + setDrawRange 로 2ms 내 필터 반영) ──
  function buildEdges() {
    relBuckets = [[], [], [], []];
    for (const [s, t, ty] of DATA.rel) relBuckets[ty].push(s, t);
    relBuckets.forEach((idxs, ty) => {
      const pos = new Float32Array(idxs.length * 3);
      for (let k = 0; k < idxs.length; k++) {
        const fi = idxs[k];
        pos[k * 3] = factPos[fi * 3];
        pos[k * 3 + 1] = factPos[fi * 3 + 1];
        pos[k * 3 + 2] = factPos[fi * 3 + 2];
      }
      const g = new THREE.BufferGeometry();
      const attr = new THREE.BufferAttribute(pos, 3);
      attr.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute('position', attr);
      const line = new THREE.LineSegments(g, new THREE.LineBasicMaterial({
        color: new THREE.Color(REL_COLORS[ty]),
        transparent: true,
        opacity: ty >= 2 ? 0.28 : 0.14,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }));
      line.frustumCulled = false;
      line.visible = relOn[ty];
      edgeLines.push(line);
      scene.add(line);
    });
  }

  function updateFilteredEdges(hasFilter) {
    let visibleRelTotal = 0;
    for (let ty = 0; ty < 4; ty++) {
      const bucket = relBuckets[ty];
      const line = edgeLines[ty];
      const attr = line.geometry.getAttribute('position');
      const arr = attr.array;
      let outVerts = 0;
      for (let k = 0; k < bucket.length; k += 2) {
        const s = bucket[k], t = bucket[k + 1];
        if (!hasFilter || (visibleMask[s] && visibleMask[t])) {
          const b = outVerts * 3;
          arr[b] = factPos[s * 3]; arr[b + 1] = factPos[s * 3 + 1]; arr[b + 2] = factPos[s * 3 + 2];
          arr[b + 3] = factPos[t * 3]; arr[b + 4] = factPos[t * 3 + 1]; arr[b + 5] = factPos[t * 3 + 2];
          outVerts += 2;
          visibleRelTotal++;
        }
      }
      attr.needsUpdate = true;
      line.geometry.setDrawRange(0, outVerts);
      line.visible = relOn[ty];
    }
    return visibleRelTotal;
  }

  function buildAdjacency() {
    const F = DATA.facts.length;
    factRels = Array.from({ length: F }, () => []);
    for (const [s, t, ty] of DATA.rel) {
      factRels[s].push({ o: t, ty, dir: 'out' });
      factRels[t].push({ o: s, ty, dir: 'in' });
    }
  }

  // ── 전 도메인 라벨 생성 (기본 상위 16개 표시, 필터 활성 시 매칭 도메인 표시) ──
  function buildLabels() {
    const ov = $('#overlay');
    DATA.domains.forEach((d, i) => {
      const el = document.createElement('div');
      el.className = 'clabel';
      el.style.fontSize = (11.5 + 6.5 * Math.sqrt(d.facts / DATA.domains[0].facts)) + 'px';
      el.style.color = d.hue;
      el.style.textShadow = '0 0 20px ' + d.hue + '66, 0 0 46px ' + d.hue + '33';
      el.innerHTML = '<span class="lnm">' + esc(d.name) + '</span><span class="cnt">' + fmt(d.facts) + ' facts</span>';
      ov.appendChild(el);
      labelEls.push({ el, cntEl: el.querySelector('.cnt'), i });
    });
  }

  // ── 핵심: 통합 필터 & 한·영 검색 적용 엔진 ──────────────
  function hasActiveFilter() {
    return (
      state.query.trim().length > 0 ||
      state.selectedDomains.size > 0 ||
      state.selectedCats.size > 0 ||
      state.selectedProjects.size > 0 ||
      state.selectedKinds.size > 0 ||
      state.connectedOnly
    );
  }

  function applyFilters(opts = {}) {
    const F = DATA.facts.length;
    const qRaw = state.query.trim().toLowerCase();
    const qTokens = qRaw ? qRaw.split(/\s+/).filter(Boolean) : [];
    const hasQ = qTokens.length > 0;
    const hasDom = state.selectedDomains.size > 0;
    const hasCat = state.selectedCats.size > 0;
    const hasProj = state.selectedProjects.size > 0;
    const hasKind = state.selectedKinds.size > 0;
    const active = hasActiveFilter();

    filteredDomCounts.fill(0);
    const visArr = visAttr.array;
    const matchedIndices = [];
    let globalQCount = 0;

    for (let i = 0; i < F; i++) {
      const f = DATA.facts[i];
      let qOk = true;
      if (hasQ) {
        const corp = searchCorpus[i];
        for (let t = 0; t < qTokens.length; t++) {
          if (!corp.includes(qTokens[t])) { qOk = false; break; }
        }
        if (qOk) globalQCount++;
      }

      // 도메인/카테고리 필터: 둘 다 선택된 경우 선택된 도메인 OR 선택된 카테고리에 속하면 통과
      let domCatOk = true;
      if (hasDom || hasCat) {
        domCatOk = (hasDom && state.selectedDomains.has(f[0])) || (hasCat && state.selectedCats.has(f[1]));
      }
      const projOk = !hasProj || state.selectedProjects.has(f[6] ?? 0);
      const kindOk = !hasKind || state.selectedKinds.has(factKindName(f));
      const connOk = !state.connectedOnly || f[3] > 0;

      const pass = qOk && domCatOk && projOk && kindOk && connOk;
      visibleMask[i] = pass ? 1 : 0;
      if (pass) {
        filteredDomCounts[f[0]]++;
        visArr[i] = hasQ ? 1.45 : 1.0;
        if (hasQ) matchedIndices.push(i);
      } else {
        visArr[i] = state.ghostMode ? 0.08 : 0.0;
      }
    }

    visAttr.needsUpdate = true;

    // 검색 결과 랭킹 (정확 구문 일치 > 카테고리/도메인 일치 > 관계 수 내림차순)
    if (hasQ) {
      matchedIndices.sort((a, b) => {
        const fa = DATA.facts[a], fb = DATA.facts[b];
        const pa = (fa[2] || '').toLowerCase().includes(qRaw) || (fa[4] || '').toLowerCase().includes(qRaw) ? 1 : 0;
        const pb = (fb[2] || '').toLowerCase().includes(qRaw) || (fb[4] || '').toLowerCase().includes(qRaw) ? 1 : 0;
        if (pa !== pb) return pb - pa;
        return (fb[3] || 0) - (fa[3] || 0);
      });
    }
    state.searchResults = matchedIndices;
    state.globalQueryMatches = globalQCount;

    const visibleRelCount = updateFilteredEdges(active);
    let visibleFactCount = 0;
    for (let i = 0; i < F; i++) if (visibleMask[i]) visibleFactCount++;

    // 상단 통계 갱신
    const stFacts = $('#stFacts');
    const stFactsTotal = $('#stFactsTotal');
    if (active) {
      stFacts.textContent = fmt(visibleFactCount);
      stFacts.classList.add('filtered');
      stFactsTotal.textContent = '/ ' + fmt(F) + ' facts';
    } else {
      stFacts.textContent = fmt(F);
      stFacts.classList.remove('filtered');
      stFactsTotal.textContent = 'facts';
    }
    $('#stRels').textContent = fmt(visibleRelCount);

    // 검색 배지 갱신
    const sc = $('#searchCount');
    if (hasQ) {
      sc.textContent = fmt(matchedIndices.length) + '건';
      sc.classList.add('show');
      $('#mpResBadge').textContent = fmt(matchedIndices.length);
    } else {
      sc.classList.remove('show');
      $('#mpResBadge').textContent = '0';
    }
    $('#searchClear').classList.toggle('show', state.query.length > 0);

    // 도메인 라벨 텍스트 갱신
    labelEls.forEach(({ cntEl, i }) => {
      const tot = DATA.domains[i].facts;
      const cur = filteredDomCounts[i];
      cntEl.textContent = active ? `${fmt(cur)} / ${fmt(tot)}` : `${fmt(tot)} facts`;
    });

    // UI 동기화 (좌측 사이드바는 절대 닫지 않고 스크롤 유지한 채 재렌더!)
    renderTopTabs();
    renderActiveFilterChips();
    renderSidebarList();
    updateSidebarBadges();

    if (opts.fly) {
      focusVisibleSubset(visibleFactCount);
    }
  }

  // 현재 필터링된 노드 집합의 중심으로 부드럽게 카메라 이동
  function focusVisibleSubset(visibleCount) {
    const F = DATA.facts.length;
    if (visibleCount <= 0) return;
    if (!hasActiveFilter()) {
      resetCameraOnly();
      return;
    }
    let sx = 0, sy = 0, sz = 0, n = 0;
    for (let i = 0; i < F; i++) {
      if (!visibleMask[i]) continue;
      sx += factPos[i * 3];
      sy += factPos[i * 3 + 1];
      sz += factPos[i * 3 + 2];
      n++;
    }
    if (!n) return;
    const cx = sx / n, cy = sy / n, cz = sz / n;
    let maxR2 = 0;
    for (let i = 0; i < F; i++) {
      if (!visibleMask[i]) continue;
      const dx = factPos[i * 3] - cx, dy = factPos[i * 3 + 1] - cy, dz = factPos[i * 3 + 2] - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > maxR2) maxR2 = d2;
    }
    const radius = Math.sqrt(maxR2);
    const dist = Math.min(1150, Math.max(190, radius * 1.65 + 140));
    controls.autoRotate = false;
    animateCam({ x: cx, y: cy, z: cz }, dist);
  }

  function resetCameraOnly() {
    camera.position.set(0, 120, 920);
    controls.target.set(0, 0, 0);
    controls.autoRotate = true;
  }

  function clearAllFilters(opts = { fly: true }) {
    state.query = '';
    $('#searchInput').value = '';
    state.selectedDomains.clear();
    state.selectedCats.clear();
    state.selectedProjects.clear();
    state.selectedKinds.clear();
    state.connectedOnly = false;
    $$('#kindGroup .kpill').forEach((b) => b.classList.remove('on'));
    $('#tgConnected').classList.remove('on');
    $('#tgConnected .state').textContent = 'OFF';
    applyFilters(opts);
  }

  // ── 활성 필터 칩 바 (한눈에 확인 + 개별 ✕ 해제 + 전체 초기화) ──
  function renderActiveFilterChips() {
    const bar = $('#activeFilters');
    if (!hasActiveFilter()) {
      bar.classList.remove('show');
      bar.innerHTML = '';
      return;
    }
    const chips = [];
    if (state.query.trim()) {
      chips.push({ kind: 'query', label: `검색: "${state.query.trim()}" (${fmt(state.searchResults.length)}건)` });
    }
    state.selectedDomains.forEach((di) => {
      chips.push({ kind: 'dom', val: di, label: `도메인: ${DATA.domains[di].name}` });
    });
    state.selectedCats.forEach((ci) => {
      chips.push({ kind: 'cat', val: ci, label: `카테고리: ${DATA.cats[ci].name}` });
    });
    state.selectedProjects.forEach((pi) => {
      chips.push({ kind: 'proj', val: pi, label: `프로젝트: ${DATA.projects[pi].name}` });
    });
    state.selectedKinds.forEach((kn) => {
      chips.push({ kind: 'fkind', val: kn, label: `유형: ${kn}` });
    });
    if (state.connectedOnly) {
      chips.push({ kind: 'conn', label: '관계보유 Fact만' });
    }

    let html = chips.map((c, idx) =>
      `<button class="fchip-pill" data-cidx="${idx}">${esc(c.label)}<span class="x">✕</span></button>`
    ).join('');
    html += `<button class="fchip-clear" id="btnClearAllFilters">전체 필터 초기화</button>`;
    bar.innerHTML = html;
    bar.classList.add('show');

    bar.querySelectorAll('.fchip-pill').forEach((el) => {
      el.onclick = () => {
        const c = chips[+el.dataset.cidx];
        if (!c) return;
        if (c.kind === 'query') { state.query = ''; $('#searchInput').value = ''; }
        else if (c.kind === 'dom') state.selectedDomains.delete(c.val);
        else if (c.kind === 'cat') state.selectedCats.delete(c.val);
        else if (c.kind === 'proj') state.selectedProjects.delete(c.val);
        else if (c.kind === 'fkind') {
          state.selectedKinds.delete(c.val);
          const btn = document.querySelector(`#kindGroup .kpill[data-kind="${c.val}"]`);
          if (btn) btn.classList.remove('on');
        } else if (c.kind === 'conn') {
          state.connectedOnly = false;
          $('#tgConnected').classList.remove('on');
          $('#tgConnected .state').textContent = 'OFF';
        }
        applyFilters({ fly: true });
      };
    });
    const clrBtn = $('#btnClearAllFilters');
    if (clrBtn) clrBtn.onclick = () => clearAllFilters({ fly: true });
  }

  // ── 고정형 좌측 사이드바 (도메인·카테고리 / 프로젝트 / 검색결과) ──
  function prepareDomainBrowserData() {
    DATA._catsByDom = Array.from({ length: DATA.domains.length }, () => []);
    DATA.cats.forEach((c, i) => { if (DATA._catsByDom[c.dom]) DATA._catsByDom[c.dom].push(i); });
    DATA._catsByDom.forEach((arr) => arr.sort((a, b) => DATA.cats[b].facts - DATA.cats[a].facts));
  }

  function setMenuOpen(open) {
    state.menuOpen = open;
    document.body.classList.toggle('menu-open', open);
    $('#navMenu').classList.toggle('on', open);
    updateRailActive();
  }

  function switchSidebarTab(tab) {
    state.mpTab = tab;
    setMenuOpen(true);
    $$('.mp-tab').forEach((b) => b.classList.toggle('on', b.dataset.mptab === tab));
    const subbar = $('#mpSubbar');
    const mpSearch = $('#mpSearch');
    if (tab === 'domains') {
      subbar.style.display = '';
      mpSearch.placeholder = '목록 내 도메인 · 카테고리 빠른 찾기';
      $('#mpHint').innerHTML = '<span>행 클릭 = <b>다중 필터 토글</b> · 우측 ▶ = 카테고리 펼침 (메뉴 유지)</span>';
    } else if (tab === 'projects') {
      subbar.style.display = '';
      mpSearch.placeholder = '목록 내 프로젝트 빠른 찾기';
      $('#mpHint').innerHTML = '<span>프로젝트 클릭 = <b>다중 필터 토글</b> (메뉴 유지)</span>';
    } else {
      subbar.style.display = 'none';
      $('#mpHint').innerHTML = '<span>결과 클릭 = <b>3D 위치 이동 & 우측 원문 보기</b> (↑/↓ 이동 가능)</span>';
    }
    updateRailActive();
    renderSidebarList({ resetScroll: true });
  }

  function updateRailActive() {
    $('#railDomains').classList.toggle('on', state.menuOpen && state.mpTab === 'domains');
    $('#railProjects').classList.toggle('on', state.menuOpen && state.mpTab === 'projects');
    $('#railSearchTab').classList.toggle('on', state.menuOpen && state.mpTab === 'results');
  }

  function updateSidebarBadges() {
    const domSelCnt = state.selectedDomains.size + state.selectedCats.size;
    $('#mpDomBadge').textContent = domSelCnt > 0 ? `${domSelCnt}선택` : fmt(DATA.domains.length);
    $('#mpProjBadge').textContent = state.selectedProjects.size > 0 ? `${state.selectedProjects.size}선택` : fmt(DATA.projects.length);
    const hasTabSel =
      (state.mpTab === 'domains' && domSelCnt > 0) ||
      (state.mpTab === 'projects' && state.selectedProjects.size > 0);
    $('#mpClearSel').classList.toggle('show', hasTabSel);
  }

  function toggleDomainFilter(di, opts = { fly: true }) {
    if (state.selectedDomains.has(di)) state.selectedDomains.delete(di);
    else state.selectedDomains.add(di);
    applyFilters(opts);
  }

  function toggleCategoryFilter(ci, opts = { fly: true }) {
    if (state.selectedCats.has(ci)) state.selectedCats.delete(ci);
    else state.selectedCats.add(ci);
    applyFilters(opts);
  }

  function toggleProjectFilter(pi, opts = { fly: true }) {
    if (state.selectedProjects.has(pi)) state.selectedProjects.delete(pi);
    else state.selectedProjects.add(pi);
    applyFilters(opts);
  }

  // 좌측 사이드바 렌더링 (스크롤 위치 완벽 보존 + 열림 상태 유지)
  function renderSidebarList(opts = {}) {
    const list = $('#mpList');
    const prevScroll = opts.resetScroll ? 0 : list.scrollTop;

    if (state.mpTab === 'domains') renderDomainsTab(list);
    else if (state.mpTab === 'projects') renderProjectsTab(list);
    else renderSearchResultsTab(list);

    list.scrollTop = prevScroll;
  }

  function renderDomainsTab(list) {
    const q = state.mpFilterText.trim().toLowerCase();
    let html = '';

    // 도메인 내 선택된 카테고리 유무 표시용
    const domHasSelCat = new Set();
    state.selectedCats.forEach((ci) => { if (DATA.cats[ci]) domHasSelCat.add(DATA.cats[ci].dom); });

    DATA.domains.forEach((d, di) => {
      const catIdxs = DATA._catsByDom[di] || [];
      const matchDom = !q || d.name.toLowerCase().includes(q);
      const matchCats = q ? catIdxs.filter((ci) => DATA.cats[ci].name.toLowerCase().includes(q)) : catIdxs;
      if (q && !matchDom && !matchCats.length) return;

      const isOpen = q ? (matchCats.length > 0 && !matchDom) || state.openDomains.has(di) : state.openDomains.has(di);
      const isSelected = state.selectedDomains.has(di);
      const hasCatSel = !isSelected && domHasSelCat.has(di);
      const limit = state.catShowLimit.get(di) || 40;
      const sourceCats = (q && !matchDom) ? matchCats : catIdxs;
      const shownCats = sourceCats.slice(0, limit);
      const remain = sourceCats.length - shownCats.length;

      html +=
        `<div class="mp-mod${isOpen ? ' open' : ''}" data-dom="${di}">` +
        `<div class="mp-mod-head${isSelected ? ' selected' : ''}${hasCatSel ? ' has-cat-sel' : ''}">` +
        `<button class="mp-dom-select" data-dom="${di}" title="클릭해 이 도메인 필터 선택/해제">` +
        `<span class="mp-check">${isSelected ? '✓' : (hasCatSel ? '•' : '')}</span>` +
        `<span class="code" style="background:${d.hue}"></span>` +
        `<span class="nm">${highlightText(d.name, q)}</span>` +
        `<span class="cnt">${fmt(d.facts)}</span>` +
        `</button>` +
        `<button class="mp-exp" data-exp="${di}" title="하위 카테고리 펼치기/접기 (${catIdxs.length}개)"><span class="chev">▶</span></button>` +
        `</div>` +
        `<div class="mp-items">`;

      for (const ci of shownCats) {
        const c = DATA.cats[ci];
        const cSel = state.selectedCats.has(ci);
        html +=
          `<div class="mp-item${cSel ? ' selected' : ''}" data-cat="${ci}">` +
          `<span class="mp-check">${cSel ? '✓' : ''}</span>` +
          `<span class="nm">${highlightText(c.name, q)}</span>` +
          `<span class="cnt">${fmt(c.facts)}</span>` +
          `</div>`;
      }
      if (remain > 0) {
        html += `<button class="mp-more" data-more="${di}">+ 하위 카테고리 ${fmt(remain)}개 더 보기</button>`;
      }
      html += `</div></div>`;
    });

    list.innerHTML = html || '<div class="mp-empty">일치하는 도메인·카테고리가 없습니다.</div>';

    // 도메인 행 클릭 → 도메인 필터 토글 (메뉴 절대 닫지 않음!)
    list.querySelectorAll('.mp-dom-select').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        toggleDomainFilter(+btn.dataset.dom, { fly: true });
      };
    });
    // 우측 화살표 클릭 → 하위 카테고리 아코디언만 토글 (열림 상태 영속 유지!)
    list.querySelectorAll('.mp-exp').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const di = +btn.dataset.exp;
        if (state.openDomains.has(di)) state.openDomains.delete(di);
        else state.openDomains.add(di);
        renderSidebarList();
      };
    });
    // 카테고리 행 클릭 → 해당 카테고리 필터 토글 (메뉴 절대 닫지 않음!)
    list.querySelectorAll('.mp-item').forEach((it) => {
      it.onclick = (e) => {
        e.stopPropagation();
        const ci = +it.dataset.cat;
        toggleCategoryFilter(ci, { fly: true });
      };
    });
    // 카테고리 더 보기
    list.querySelectorAll('.mp-more').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const di = +btn.dataset.more;
        state.catShowLimit.set(di, (state.catShowLimit.get(di) || 40) + 120);
        renderSidebarList();
      };
    });
  }

  function renderProjectsTab(list) {
    const q = state.mpFilterText.trim().toLowerCase();
    let html = '';
    DATA.projects.forEach((p, pi) => {
      if (q && !p.name.toLowerCase().includes(q)) return;
      const sel = state.selectedProjects.has(pi);
      html +=
        `<div class="mp-proj${sel ? ' selected' : ''}" data-proj="${pi}">` +
        `<span class="mp-check">${sel ? '✓' : ''}</span>` +
        `<span class="nm">${highlightText(p.name, q)}</span>` +
        `<span class="cnt">${fmt(p.facts)}</span>` +
        `</div>`;
    });
    list.innerHTML = html || '<div class="mp-empty">일치하는 프로젝트가 없습니다.</div>';
    list.querySelectorAll('.mp-proj').forEach((row) => {
      row.onclick = () => toggleProjectFilter(+row.dataset.proj, { fly: true });
    });
  }

  function renderSearchResultsTab(list) {
    const q = state.query.trim();
    if (!q) {
      list.innerHTML =
        '<div class="mp-empty">상단 검색창(<b>⌘K</b>)에 한글 또는 영문 키워드를 입력하세요.<br><br>' +
        '예: <code>oauth</code>, <code>supabase</code>, <code>동기화</code>, <code>hook</code>, <code>vitest</code><br>' +
        '여러 단어를 띄어쓰면 모두 포함된 Fact를 찾습니다.</div>';
      return;
    }

    const res = state.searchResults;
    if (!res.length) {
      if (state.globalQueryMatches > 0) {
        list.innerHTML =
          `<div class="mp-empty">현재 선택된 필터 안에서는 일치하는 Fact가 없습니다.<br>` +
          `(전체 기억에서는 <b>${fmt(state.globalQueryMatches)}건</b> 일치)<br><br>` +
          `<button class="fchip-pill" id="btnExpandGlobalSearch" style="margin:0 auto">필터 해제하고 ${fmt(state.globalQueryMatches)}건 모두 보기</button></div>`;
        const b = $('#btnExpandGlobalSearch');
        if (b) b.onclick = () => {
          state.selectedDomains.clear();
          state.selectedCats.clear();
          state.selectedProjects.clear();
          state.selectedKinds.clear();
          state.connectedOnly = false;
          $$('#kindGroup .kpill').forEach((el) => el.classList.remove('on'));
          $('#tgConnected').classList.remove('on');
          $('#tgConnected .state').textContent = 'OFF';
          applyFilters({ fly: true });
        };
      } else {
        list.innerHTML = `<div class="mp-empty">"<b>${esc(q)}</b>" 에 일치하는 Fact가 없습니다.<br>철자나 다른 한·영 키워드로 검색해 보세요.</div>`;
      }
      return;
    }

    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = res.slice(0, 150);
    let html = `<div style="padding:4px 4px 8px;font-size:10px;color:var(--dim);font-family:var(--mono)">일치 결과 <b style="color:var(--teal)">${fmt(res.length)}</b>건${res.length > 150 ? ' (상위 150건 표시)' : ''}</div>`;

    for (const idx of shown) {
      const f = DATA.facts[idx];
      const dom = DATA.domains[f[0]] || { name: '–', hue: '#888' };
      const cat = DATA.cats[f[1]];
      const kind = factKindName(f);
      const proj = factProjName(f);
      const primary = f[2] || '';
      const altEn = f[4] || '';
      const matchedInAltOnly = altEn && tokens.some((tk) => !primary.toLowerCase().includes(tk) && altEn.toLowerCase().includes(tk));

      html +=
        `<div class="sr-card${state.selectedFactIdx === idx ? ' active' : ''}" data-fidx="${idx}">` +
        `<div class="sr-meta">` +
        `<span class="sr-dom"><i style="background:${dom.hue}"></i>${esc(dom.name)}</span>` +
        `<span class="sr-kind">${esc(kind)}</span>` +
        `<span>${esc(proj)}</span>` +
        (f[3] > 0 ? `<span>관계 ${fmt(f[3])}</span>` : '') +
        `</div>` +
        `<div class="sr-txt">${highlightTokens(primary, tokens)}</div>` +
        (matchedInAltOnly ? `<div class="sr-alt">EN: ${highlightTokens(altEn, tokens)}</div>` : '') +
        (cat && cat.name !== 'Uncategorized' ? `<div style="margin-top:4px;font-size:9px;color:var(--dim2);font-family:var(--mono)"># ${ highlightTokens(cat.name, tokens) }</div>` : '') +
        `</div>`;
    }
    list.innerHTML = html;

    list.querySelectorAll('.sr-card').forEach((card) => {
      card.onclick = () => {
        const idx = +card.dataset.fidx;
        openPanel(idx, { fly: true });
        list.querySelectorAll('.sr-card.active').forEach((c) => c.classList.remove('active'));
        card.classList.add('active');
      };
    });
  }

  function highlightText(text, q) {
    if (!q) return esc(text);
    const re = new RegExp('(' + escReg(q) + ')', 'ig');
    return esc(text).replace(re, '<mark>$1</mark>');
  }

  function highlightTokens(text, tokens) {
    if (!tokens || !tokens.length) return esc(text);
    const valid = tokens.filter(Boolean).map(escReg);
    if (!valid.length) return esc(text);
    const re = new RegExp('(' + valid.join('|') + ')', 'ig');
    return esc(text).replace(re, '<mark>$1</mark>');
  }

  // ── 이벤트 배선 ─────────────────────────────
  function wireEvents() {
    // 좌측 패널 열기/접기 (사용자 수동 조작 시에만 토글)
    $('#navMenu').onclick = () => setMenuOpen(!state.menuOpen);
    $('#mpCollapse').onclick = () => setMenuOpen(false);

    // 좌측 아이콘 레일
    $('#railHome').onclick = () => {
      closePanel();
      clearAllFilters({ fly: false });
      resetCameraOnly();
    };
    $('#railDomains').onclick = () => {
      if (state.menuOpen && state.mpTab === 'domains') setMenuOpen(false);
      else switchSidebarTab('domains');
    };
    $('#railProjects').onclick = () => {
      if (state.menuOpen && state.mpTab === 'projects') setMenuOpen(false);
      else switchSidebarTab('projects');
    };
    $('#railSearchTab').onclick = () => {
      if (state.menuOpen && state.mpTab === 'results') setMenuOpen(false);
      else { switchSidebarTab('results'); $('#searchInput').focus(); }
    };
    $('#railRel').onclick = () => {
      const allOn = relOn.every(Boolean);
      if (allOn) {
        [false, false, true, true].forEach((v, i) => setRel(i, v));
      } else {
        relOn.forEach((_, i) => setRel(i, true));
      }
    };

    // 사이드바 상단 3탭
    $$('.mp-tab').forEach((btn) => {
      btn.onclick = () => switchSidebarTab(btn.dataset.mptab);
    });

    // 사이드바 내부 목록 검색 (도메인/카테고리 또는 프로젝트 빠른 찾기)
    const mpSearch = $('#mpSearch');
    const mpSearchClear = $('#mpSearchClear');
    mpSearch.addEventListener('input', () => {
      state.mpFilterText = mpSearch.value;
      mpSearchClear.classList.toggle('show', state.mpFilterText.length > 0);
      renderSidebarList({ resetScroll: true });
    });
    mpSearchClear.onclick = () => {
      state.mpFilterText = '';
      mpSearch.value = '';
      mpSearchClear.classList.remove('show');
      renderSidebarList({ resetScroll: true });
    };
    $('#mpClearSel').onclick = () => {
      if (state.mpTab === 'domains') {
        state.selectedDomains.clear();
        state.selectedCats.clear();
      } else if (state.mpTab === 'projects') {
        state.selectedProjects.clear();
      }
      applyFilters({ fly: true });
    };

    // 상단 통합 Fact 검색 (1글자 한글 포함 즉시 동작 + Enter 즉시 포커스 + ✕ 초기화)
    let searchT = null;
    const sInput = $('#searchInput');
    sInput.addEventListener('input', () => {
      clearTimeout(searchT);
      const val = sInput.value;
      $('#searchClear').classList.toggle('show', val.length > 0);
      searchT = setTimeout(() => {
        state.query = val;
        if (val.trim().length > 0 && state.mpTab !== 'results') {
          switchSidebarTab('results');
        }
        applyFilters({ fly: val.trim().length > 0 });
      }, 180);
    });
    sInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        clearTimeout(searchT);
        state.query = sInput.value;
        if (state.query.trim().length > 0) {
          switchSidebarTab('results');
          applyFilters({ fly: true });
          if (state.searchResults.length > 0) {
            openPanel(state.searchResults[0], { fly: true });
            renderSidebarList();
          }
        } else {
          applyFilters({ fly: true });
        }
      }
    });
    $('#searchClear').onclick = () => {
      state.query = '';
      sInput.value = '';
      $('#searchClear').classList.remove('show');
      applyFilters({ fly: true });
      sInput.focus();
    };

    // Fact 유형 다중 토글 알약
    $$('#kindGroup .kpill').forEach((btn) => {
      btn.onclick = () => {
        const k = btn.dataset.kind;
        if (state.selectedKinds.has(k)) state.selectedKinds.delete(k);
        else state.selectedKinds.add(k);
        btn.classList.toggle('on', state.selectedKinds.has(k));
        applyFilters({ fly: true });
      };
    });

    // 관계 엣지 토글
    $$('.reltog').forEach((t) => {
      const ty = +t.dataset.ty;
      t.onclick = () => setRel(ty, !relOn[ty]);
    });

    // 라벨 표시 / 비매칭 고스트 / 관계보유만 토글
    $('#tgLabels').onclick = (e) => {
      showLabels = !showLabels;
      e.currentTarget.classList.toggle('on', showLabels);
      e.currentTarget.querySelector('.state').textContent = showLabels ? 'ON' : 'OFF';
      $('#overlay').style.display = showLabels ? '' : 'none';
    };
    $('#tgGhost').onclick = (e) => {
      state.ghostMode = !state.ghostMode;
      e.currentTarget.classList.toggle('on', state.ghostMode);
      e.currentTarget.querySelector('.state').textContent = state.ghostMode ? '흐리게' : '숨김';
      applyFilters({ fly: false });
    };
    $('#tgConnected').onclick = (e) => {
      state.connectedOnly = !state.connectedOnly;
      e.currentTarget.classList.toggle('on', state.connectedOnly);
      e.currentTarget.querySelector('.state').textContent = state.connectedOnly ? 'ON' : 'OFF';
      applyFilters({ fly: true });
    };

    // 우측 상세 패널 닫기
    $('#rpClose').onclick = () => closePanel();

    // 레일 툴팁
    $$('#rail [data-tip]').forEach((b) => {
      b.addEventListener('mouseenter', () => {
        const tip = $('#railTip');
        tip.textContent = b.dataset.tip;
        tip.style.top = b.getBoundingClientRect().top + 'px';
        tip.classList.add('show');
      });
      b.addEventListener('mouseleave', () => $('#railTip').classList.remove('show'));
    });

    // 키보드 단축키 (⌘K 검색 포커스, Esc 우측 상세패널만 닫고 좌측 메뉴는 유지, ↑/↓ 검색결과 이동)
    window.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        $('#searchInput').focus();
        $('#searchInput').select();
      } else if (e.key === 'Escape') {
        if ($('#rpanel').classList.contains('show')) closePanel();
      } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && state.mpTab === 'results' && state.searchResults.length > 0 && document.activeElement !== $('#mpSearch')) {
        e.preventDefault();
        const curPos = state.searchResults.indexOf(state.selectedFactIdx);
        const nextPos = e.key === 'ArrowDown'
          ? Math.min(state.searchResults.length - 1, curPos + 1)
          : Math.max(0, curPos <= 0 ? 0 : curPos - 1);
        const nextIdx = state.searchResults[nextPos];
        openPanel(nextIdx, { fly: true });
        renderSidebarList();
        const activeCard = document.querySelector(`.sr-card[data-fidx="${nextIdx}"]`);
        if (activeCard) activeCard.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function setRel(ty, on) {
    relOn[ty] = on;
    edgeLines[ty].visible = on;
    document.querySelector('.reltog[data-ty="' + ty + '"]').classList.toggle('on', on);
  }

  // ── hover / raycast (필터로 숨겨진 노드는 건너뜀!) ──
  function updateHover(now) {
    if (!factPoints) return;
    if (!rayDirty && now - lastRayAt < RAY_INTERVAL_MS) return;
    const moved = rayDirty;
    rayDirty = false;
    lastRayAt = now;
    raycaster.setFromCamera(mouse, camera);
    const hits = raycaster.intersectObject(factPoints, false);
    let idx = -1;
    for (let i = 0; i < hits.length; i++) {
      if (visibleMask[hits[i].index]) { idx = hits[i].index; break; }
    }
    if (idx === hovered) {
      if (idx >= 0 && moved) positionHover();
      return;
    }
    hovered = idx;
    const hc = $('#hover');
    if (idx < 0) {
      hc.classList.remove('show');
      renderer.domElement.style.cursor = '';
      return;
    }
    renderer.domElement.style.cursor = 'pointer';
    const f = DATA.facts[idx], dom = DATA.domains[f[0]], cat = DATA.cats[f[1]];
    hc.innerHTML =
      '<div class="kind"><i style="background:' + dom.hue + '"></i>' + esc(dom.name) + ' · ' + esc(factKindName(f)) + '</div>' +
      '<div class="name">' + esc(f[2]) + '</div>' +
      '<div class="row"><span>카테고리</span><b>' + esc(cat ? cat.name : '–') + '</b></div>' +
      '<div class="row"><span>프로젝트</span><b>' + esc(factProjName(f)) + '</b></div>' +
      '<div class="row"><span>관계 수</span><b>' + fmt(f[3]) + '</b></div>';
    hc.classList.add('show');
    positionHover();
  }

  function positionHover() {
    const hc = $('#hover'), r = renderer.domElement.getBoundingClientRect();
    let x = ((mouse.x + 1) / 2) * r.width + r.left + 16;
    let y = ((1 - mouse.y) / 2) * r.height + r.top + 16;
    if (x + hc.offsetWidth > innerWidth - 8) x -= hc.offsetWidth + 32;
    if (y + hc.offsetHeight > innerHeight - 8) y -= hc.offsetHeight + 32;
    hc.style.left = x + 'px';
    hc.style.top = y + 'px';
  }

  // ── 비차단 우측 상세 패널 (한·영 원문 + 빠른 필터 + 연결된 관계 탐색) ──
  function openPanel(idx, opts = { fly: true }) {
    state.selectedFactIdx = idx;
    controls.autoRotate = false;
    const f = DATA.facts[idx], dom = DATA.domains[f[0]], cat = DATA.cats[f[1]];
    const kind = factKindName(f), proj = factProjName(f), dt = f[7] || '', tags = f[8] || '';
    const rels = factRels[idx] || [];
    const byType = [0, 0, 0, 0];
    rels.forEach((r) => byType[r.ty]++);
    const TNAME = DATA.relTypes;
    const qTokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);

    let html =
      '<div class="rp-badges">' +
      '<span class="rp-badge act" id="rpFilterDom" title="이 도메인으로 필터" style="border-color:' + dom.hue + '66;color:' + dom.hue + '"><i style="background:' + dom.hue + '"></i>' + esc(dom.name) + '</span>' +
      '<span class="rp-badge act" id="rpFilterCat" title="이 카테고리로 필터">' + esc(cat ? cat.name : 'Uncategorized') + '</span>' +
      '<span class="rp-badge">' + esc(kind.toUpperCase()) + '</span>' +
      '</div>' +
      '<div class="rp-fact">' + highlightTokens(f[2] || '', qTokens) + '</div>' +
      (f[4] ? '<div class="rp-en">' + highlightTokens(f[4], qTokens) + '</div>' : '') +
      '<div class="rp-meta">' +
      '<span>프로젝트: ' + esc(proj) + '</span>' +
      (dt ? '<span>날짜: ' + esc(dt) + '</span>' : '') +
      '<span>관계: ' + fmt(f[3]) + '</span>' +
      (tags ? '<span>태그: ' + esc(tags) + '</span>' : '') +
      '</div>' +
      '<div class="rp-quick">' +
      '<button class="rp-qbtn" id="rpOnlyDom">이 도메인만 보기</button>' +
      (cat ? '<button class="rp-qbtn" id="rpOnlyCat">이 카테고리만 보기</button>' : '') +
      (f[6] != null ? '<button class="rp-qbtn" id="rpOnlyProj">이 프로젝트만 보기</button>' : '') +
      '</div>' +
      '<div class="rp-trio">' +
      '<div class="cell"><div class="l">Supports</div><div class="v" style="color:var(--rel0)">' + byType[0] + '</div></div>' +
      '<div class="cell"><div class="l">Influences</div><div class="v" style="color:var(--rel1)">' + byType[1] + '</div></div>' +
      '<div class="cell"><div class="l">Super/Contra</div><div class="v" style="color:var(--rel3)">' + (byType[2] + byType[3]) + '</div></div>' +
      '</div>';

    const order = [3, 2, 1, 0];
    const sorted = rels.slice().sort((a, b) => order.indexOf(a.ty) - order.indexOf(b.ty)).slice(0, 80);
    html += '<div class="rp-sect"><div class="sh"><span>연결된 관계 (' + rels.length + ')</span><span>클릭해 이동</span></div>';
    if (!sorted.length) html += '<div class="rp-empty">이 Fact에 연결된 관계가 없습니다.</div>';
    for (const r of sorted) {
      const of = DATA.facts[r.o];
      html +=
        '<div class="rp-item" data-go="' + r.o + '">' +
        '<span class="rt" style="background:' + REL_COLORS[r.ty] + '"></span>' +
        '<span class="nm">' + esc(of[2]) + '</span>' +
        '<span class="ty">' + (r.dir === 'out' ? '→' : '←') + ' ' + TNAME[r.ty].slice(0, 4) + '</span></div>';
    }
    html += '</div>';

    $('#rpInner').innerHTML = html;
    $('#rpInner').querySelectorAll('.rp-item').forEach((el) => {
      el.onclick = () => openPanel(+el.dataset.go, { fly: true });
    });

    const setOnlyDom = () => {
      state.selectedDomains.clear(); state.selectedCats.clear();
      state.selectedDomains.add(f[0]);
      applyFilters({ fly: true });
    };
    const setOnlyCat = () => {
      state.selectedDomains.clear(); state.selectedCats.clear();
      state.selectedCats.add(f[1]);
      state.openDomains.add(f[0]);
      applyFilters({ fly: true });
    };
    const setOnlyProj = () => {
      state.selectedProjects.clear();
      state.selectedProjects.add(f[6]);
      applyFilters({ fly: true });
    };
    if ($('#rpFilterDom')) $('#rpFilterDom').onclick = setOnlyDom;
    if ($('#rpOnlyDom')) $('#rpOnlyDom').onclick = setOnlyDom;
    if ($('#rpFilterCat')) $('#rpFilterCat').onclick = setOnlyCat;
    if ($('#rpOnlyCat')) $('#rpOnlyCat').onclick = setOnlyCat;
    if ($('#rpOnlyProj')) $('#rpOnlyProj').onclick = setOnlyProj;

    $('#rpanel').classList.add('show');
    document.body.classList.add('rpanel-open');
    highlightSelEdges(idx);
    if (opts.fly !== false) flyTo(idx);
  }

  function closePanel() {
    state.selectedFactIdx = -1;
    $('#rpanel').classList.remove('show');
    document.body.classList.remove('rpanel-open');
    clearSelEdges();
  }

  function clearSelEdges() {
    if (selEdges) {
      scene.remove(selEdges);
      selEdges.geometry.dispose();
      selEdges.material.dispose();
      selEdges = null;
    }
  }

  function highlightSelEdges(idx) {
    clearSelEdges();
    const rels = factRels[idx] || [];
    if (!rels.length) return;
    const pos = new Float32Array(rels.length * 6), col = new Float32Array(rels.length * 6);
    rels.forEach((r, k) => {
      const c = hexToRGB(REL_COLORS[r.ty]);
      pos.set([factPos[idx * 3], factPos[idx * 3 + 1], factPos[idx * 3 + 2], factPos[r.o * 3], factPos[r.o * 3 + 1], factPos[r.o * 3 + 2]], k * 6);
      col.set([c[0], c[1], c[2], c[0], c[1], c[2]], k * 6);
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    selEdges = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.92, depthWrite: false, blending: THREE.AdditiveBlending }));
    selEdges.frustumCulled = false;
    scene.add(selEdges);
  }

  function flyTo(idx) {
    const tx = factPos[idx * 3], ty = factPos[idx * 3 + 1], tz = factPos[idx * 3 + 2];
    controls.autoRotate = false;
    animateCam({ x: tx, y: ty, z: tz }, 175);
  }

  let camAnim = null;
  function animateCam(target, dist) {
    const dir = new THREE.Vector3().subVectors(camera.position, controls.target);
    if (dir.lengthSq() < 1e-4) dir.set(0, 0.15, 1);
    dir.normalize();
    const toPos = new THREE.Vector3(target.x, target.y, target.z).add(dir.multiplyScalar(dist));
    camAnim = { fromT: controls.target.clone(), toT: new THREE.Vector3(target.x, target.y, target.z), fromP: camera.position.clone(), toP: toPos, t: 0 };
  }

  // ── 3D 도메인 라벨 투영 (필터 상태에 맞춰 매칭 도메인만 깔끔하게 표시) ──
  function updateLabels() {
    if (!showLabels) return;
    const active = hasActiveFilter();
    const w = renderer.domElement.clientWidth, h = renderer.domElement.clientHeight;
    let shown = 0;
    for (const { el, i } of labelEls) {
      const cnt = filteredDomCounts[i];
      const shouldShow = active ? (cnt > 0 && shown < 18) : (i < 16);
      if (!shouldShow) { el.style.display = 'none'; continue; }
      const c = domCenters[i];
      _labelV.set(c.x, c.y + c.r * 0.9, c.z).project(camera);
      if (_labelV.z > 1) { el.style.display = 'none'; continue; }
      shown++;
      el.style.display = '';
      const x = (_labelV.x + 1) / 2 * w, y = (1 - _labelV.y) / 2 * h;
      el.style.transform = 'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0) translate(-50%,-50%)';
      el.style.opacity = Math.max(0.18, 1 - Math.max(0, (_labelV.z - 0.9)) * 8).toFixed(3);
    }
  }

  // ── 렌더 루프 ──────────────────────────────
  let _ecoPrev = 0, _ecoAcc = 0, _ecoN = 0, _ecoDpr = 0;
  function animate() {
    requestAnimationFrame(animate);
    const now = performance.now();
    if (camAnim) {
      camAnim.t = Math.min(1, camAnim.t + 0.055);
      const e = 1 - Math.pow(1 - camAnim.t, 3);
      controls.target.lerpVectors(camAnim.fromT, camAnim.toT, e);
      camera.position.lerpVectors(camAnim.fromP, camAnim.toP, e);
      if (camAnim.t >= 1) camAnim = null;
    }
    controls.update();
    updateHover(now);
    updateLabels();
    renderer.render(scene, camera);
    if (_ecoDpr === 0) _ecoDpr = renderer.getPixelRatio();
    if (_ecoPrev > 0) {
      const dt = Math.min(now - _ecoPrev, 100);
      _ecoAcc += dt; _ecoN++;
      if (_ecoN >= 90) {
        const avg = _ecoAcc / _ecoN; _ecoAcc = 0; _ecoN = 0;
        if (avg > 28 && _ecoDpr > 1) {
          _ecoDpr = Math.max(1, _ecoDpr - 0.25);
          const st = renderer.domElement.parentElement;
          renderer.setPixelRatio(_ecoDpr);
          renderer.setSize(st.clientWidth, st.clientHeight);
        }
      }
    }
    _ecoPrev = now;
  }
})();
