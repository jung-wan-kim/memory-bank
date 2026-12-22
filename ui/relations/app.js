import { esc, FACETS, Facts, isFiltering, mark, noFilter, wordsOf } from './facts.js';
import { COLORS, Galaxy } from './galaxy.js';

/**
 * Knowledge Galaxy: the facts of the index as a picture, with a panel to pick from on the left and the fact that is looked
 * at on the right. `filter` says what is picked, and refresh() shows all of the page anew from it. Elements say in data-do
 * what a click on them does: the name of one of the ACTIONS and what it is given.
 */

const $ = (selector) => document.querySelector(selector);
const number = (count) => count.toLocaleString('en-US');
const RESULTS_SHOWN = 150;
const USUAL_LINES = [false, false, true, true];

let facts;
let galaxy;
let filter = noFilter();
let found;
const view = { tab: 'domains', find: '', open: new Set([0, 1]), more: new Map(), fact: -1, lines: [...USUAL_LINES], hasLabels: true, hasGhosts: false };

// ---- What the page shows of a filter

function refresh({ fly = false } = {}) {
  const isFiltered = isFiltering(filter);
  found = facts.select(filter);
  const lines = galaxy.show(found.shown, { isSearch: found.words.length > 0, hasGhosts: view.hasGhosts, isFiltered });
  $('#stFacts').textContent = number(found.left.length);
  $('#stFacts').classList.toggle('filtered', isFiltered);
  $('#stFactsTotal').textContent = isFiltered ? `/ ${number(facts.rows.length)} facts` : 'facts';
  $('#stRels').textContent = number(lines);
  $('#searchCount').textContent = `${number(found.hits.length)}건`;
  $('#searchCount').classList.toggle('show', found.words.length > 0);
  $('#searchClear').classList.toggle('show', filter.query !== '');
  $('#tabs').innerHTML = button('tab', 'onlyDomain', filter.picked.domains.size + filter.picked.cats.size === 0, '전체 도메인')
    + facts.domains.slice(0, 8).map(({ name, hue }, i) => button('tab', `toggle domains ${i}`, filter.picked.domains.has(i), `<span class="sw" style="background:${hue}"></span>${esc(name)}`)).join('');
  $('#activeFilters').innerHTML = isFiltered ? chips() : '';
  document.querySelectorAll('#kindGroup .kpill').forEach((pill, i) => pill.classList.toggle('on', filter.picked.kinds.has(i)));
  sayState('#tgConnected', filter.connected, ['OFF', 'ON']);
  showPanel();
  if (fly && isFiltered) galaxy.flyTo(found.left);
  else if (fly) galaxy.goHome();
}

const button = (kind, does, isOn, html) => `<button class="${kind}${isOn ? ' on' : ''}" data-do="${does}">${html}</button>`;
function chips() {
  const chip = (does, label) => button('fchip-pill', does, false, `${esc(label)}<span class="x">✕</span>`);
  return [
    ...(filter.query.trim() ? [chip('search', `검색: "${filter.query.trim()}" (${number(found.hits.length)}건)`)] : []),
    ...Object.entries(FACETS).flatMap(([facet, { label }]) => [...filter.picked[facet]].map((i) => chip(`toggle ${facet} ${i}`, `${label}: ${facts[facet][i].name}`))),
    ...(filter.connected ? [chip('connected', '관계보유 Fact만')] : []),
    '<button class="fchip-clear" data-do="clear">전체 필터 초기화</button>',
  ].join('');
}
function sayState(toggle, isOn, [off, on]) {
  $(toggle).classList.toggle('on', isOn);
  $(`${toggle} .state`).textContent = isOn ? on : off;
}

// ---- The panel on the left

const TABS = {
  domains: { find: '목록 내 도메인 · 카테고리 빠른 찾기', hint: '행 클릭 = <b>다중 필터 토글</b> · 우측 ▶ = 카테고리 펼침 (메뉴 유지)', facets: ['domains', 'cats'], list: domainList, rail: '#railDomains' },
  projects: { find: '목록 내 프로젝트 빠른 찾기', hint: '프로젝트 클릭 = <b>다중 필터 토글</b> (메뉴 유지)', facets: ['projects'], list: projectList, rail: '#railProjects' },
  results: { hint: '결과 클릭 = <b>3D 위치 이동 & 우측 원문 보기</b> (↑/↓ 이동 가능)', facets: [], list: resultList, rail: '#railSearchTab' },
};

function showPanel({ fromTop = false } = {}) {
  const tab = TABS[view.tab];
  const picked = (facets) => facets.reduce((sum, facet) => sum + filter.picked[facet].size, 0);
  const isOpen = document.body.classList.contains('menu-open');
  $('#navMenu').classList.toggle('on', isOpen);
  for (const [name, { rail, facets }] of Object.entries(TABS)) {
    $(rail).classList.toggle('on', isOpen && name === view.tab);
    $(`.mp-tab[data-do="tab ${name}"]`).classList.toggle('on', name === view.tab);
    $(`.mp-tab[data-do="tab ${name}"] .badge`).textContent = facets.length === 0 ? number(found.hits.length) : picked(facets) > 0 ? `${picked(facets)}선택` : number(facts[facets[0]].length);
  }
  $('#mpSubbar').style.display = tab.find ? '' : 'none';
  $('#mpSearch').placeholder = tab.find ?? '';
  $('#mpSearchClear').classList.toggle('show', view.find !== '');
  $('#mpClearSel').classList.toggle('show', picked(tab.facets) > 0);
  $('#mpHint').innerHTML = `<span>${tab.hint}</span>`;
  const list = $('#mpList');
  const at = fromTop ? 0 : list.scrollTop;
  list.innerHTML = tab.list(wordsOf(view.find).join(' '));
  list.scrollTop = at;
}

/** A row to pick a domain, a category or a project by. */
function row(facet, i, find, { classes, before = '', mark: sign = '' }) {
  const isPicked = filter.picked[facet].has(i);
  const { name, facts: count } = facts[facet][i];
  return `<button class="${classes}${isPicked ? ' selected' : ''}" data-do="toggle ${facet} ${i}"><span class="mp-check">${isPicked ? '✓' : sign}</span>${before}<span class="nm">${mark(name, find ? [find] : [])}</span><span class="cnt">${number(count)}</span></button>`;
}
const has = (item, find) => item.name.toLowerCase().includes(find);

function domainList(find) {
  return facts.domains.map((domain, i) => {
    const matching = facts.catsOf[i].filter((cat) => has(facts.cats[cat], find));
    const isFound = has(domain, find);
    if (!isFound && matching.length === 0) return '';
    const cats = isFound ? facts.catsOf[i] : matching;
    const shown = cats.slice(0, view.more.get(i) ?? 40);
    const isOpen = view.open.has(i) || !isFound;
    const hasPicked = !filter.picked.domains.has(i) && facts.catsOf[i].some((cat) => filter.picked.cats.has(cat));
    return `<div class="mp-mod${isOpen ? ' open' : ''}">
      <div class="mp-mod-head${hasPicked ? ' has-cat-sel' : ''}">
        ${row('domains', i, find, { classes: 'mp-dom', before: `<span class="code" style="background:${domain.hue}"></span>`, mark: hasPicked ? '•' : '' })}
        <button class="mp-exp" data-do="expand ${i}" title="하위 카테고리 펼치기/접기 (${facts.catsOf[i].length}개)"><span class="chev">▶</span></button>
      </div>
      ${isOpen ? `<div class="mp-items">${shown.map((cat) => row('cats', cat, find, { classes: 'mp-item' })).join('')}
        ${cats.length > shown.length ? `<button class="mp-more" data-do="more ${i}">+ 하위 카테고리 ${number(cats.length - shown.length)}개 더 보기</button>` : ''}</div>` : ''}
    </div>`;
  }).join('') || '<div class="mp-empty">일치하는 도메인·카테고리가 없습니다.</div>';
}

function projectList(find) {
  return facts.projects.map((project, i) => (has(project, find) ? row('projects', i, find, { classes: 'mp-proj' }) : '')).join('') || '<div class="mp-empty">일치하는 프로젝트가 없습니다.</div>';
}

function resultList() {
  const { hits, everywhere, words } = found;
  if (words.length === 0) {
    return `<div class="mp-empty">상단 검색창(<b>⌘K</b>)에 한글 또는 영문 키워드를 입력하세요.<br><br>예: <code>oauth</code>, <code>supabase</code>, <code>동기화</code>, <code>hook</code>, <code>vitest</code><br>
      여러 단어를 띄어쓰면 모두 포함된 Fact를 찾습니다.</div>`;
  }
  if (hits.length === 0 && everywhere > 0) {
    return `<div class="mp-empty">현재 선택된 필터 안에서는 일치하는 Fact가 없습니다.<br>(전체 기억에서는 <b>${number(everywhere)}건</b> 일치)<br><br>
      <button class="fchip-pill" data-do="searchAll">필터 해제하고 ${number(everywhere)}건 모두 보기</button></div>`;
  }
  if (hits.length === 0) return `<div class="mp-empty">"<b>${esc(filter.query.trim())}</b>" 에 일치하는 Fact가 없습니다.<br>철자나 다른 한·영 키워드로 검색해 보세요.</div>`;
  return `<div class="sr-count">일치 결과 <b>${number(hits.length)}</b>건${hits.length > RESULTS_SHOWN ? ` (상위 ${RESULTS_SHOWN}건 표시)` : ''}</div>${hits.slice(0, RESULTS_SHOWN).map((i) => {
    const [domain, , text, degree, english] = facts.rows[i];
    const names = facts.namesOf(facts.rows[i]);
    const isInEnglish = words.some((word) => !text.toLowerCase().includes(word) && english.toLowerCase().includes(word));
    return `<div class="sr-card${view.fact === i ? ' active' : ''}" data-do="open ${i}">
      <div class="sr-meta"><span class="sr-dom"><i style="background:${facts.domains[domain].hue}"></i>${esc(names.domains)}</span><span class="sr-kind">${esc(names.kinds)}</span>
        <span>${esc(names.projects)}</span>${degree > 0 ? `<span>관계 ${number(degree)}</span>` : ''}</div>
      <div class="sr-txt">${mark(text, words)}</div>
      ${isInEnglish ? `<div class="sr-alt">EN: ${mark(english, words)}</div>` : ''}
      ${names.cats !== 'Uncategorized' ? `<div class="sr-cat"># ${mark(names.cats, words)}</div>` : ''}
    </div>`;
  }).join('')}`;
}

// ---- The fact that is looked at

function openFact(i) {
  view.fact = i;
  const [domain, cat, text, degree, english, , project, date, tags] = facts.rows[i];
  const names = facts.namesOf(facts.rows[i]);
  const { hue } = facts.domains[domain];
  const links = facts.linksOf[i];
  const count = (...types) => links.filter(({ type }) => types.includes(type)).length;
  const cell = (label, types, color) => `<div class="cell"><div class="l">${label}</div><div class="v" style="color:var(--rel${color})">${count(...types)}</div></div>`;
  const words = wordsOf(filter.query);
  $('#rpInner').innerHTML = `
    <div class="rp-badges">
      <button class="rp-badge act" data-do="onlyDomain ${domain}" title="이 도메인으로 필터" style="border-color:${hue}66;color:${hue}"><i style="background:${hue}"></i>${esc(names.domains)}</button>
      <button class="rp-badge act" data-do="onlyCat ${cat}" title="이 카테고리로 필터">${esc(names.cats)}</button>
      <span class="rp-badge">${esc(names.kinds.toUpperCase())}</span>
    </div>
    <div class="rp-fact">${mark(text, words)}</div>
    ${english ? `<div class="rp-en">${mark(english, words)}</div>` : ''}
    <div class="rp-meta">${[['프로젝트', names.projects], ['날짜', date], ['관계', number(degree)], ['태그', tags]].filter(([, value]) => value).map(([label, value]) => `<span>${label}: ${esc(value)}</span>`).join('')}</div>
    <div class="rp-quick">
      <button class="rp-qbtn" data-do="onlyDomain ${domain}">이 도메인만 보기</button><button class="rp-qbtn" data-do="onlyCat ${cat}">이 카테고리만 보기</button>
      <button class="rp-qbtn" data-do="onlyProject ${project}">이 프로젝트만 보기</button>
    </div>
    <div class="rp-trio">${cell('Supports', [0], 0)}${cell('Influences', [1], 1)}${cell('Super/Contra', [2, 3], 3)}</div>
    <div class="rp-sect"><div class="sh"><span>연결된 관계 (${links.length})</span><span>클릭해 이동</span></div>
      ${links.toSorted((a, b) => b.type - a.type).slice(0, 80).map(({ to, type, isOut }) => `<div class="rp-item" data-do="open ${to}"><span class="rt" style="background:${COLORS[type]}"></span>
        <span class="nm">${esc(facts.rows[to][2])}</span><span class="ty">${isOut ? '→' : '←'} ${facts.relTypes[type].slice(0, 4)}</span></div>`).join('') || '<div class="rp-empty">이 Fact에 연결된 관계가 없습니다.</div>'}
    </div>`;
  document.body.classList.add('rpanel-open');
  galaxy.select(i);
  showPanel();
}

function closeFact() {
  view.fact = -1;
  document.body.classList.remove('rpanel-open');
  galaxy.select(-1);
}

function showHover(i, { x, y }) {
  const card = $('#hover');
  card.classList.toggle('show', i >= 0);
  if (i < 0) return;
  const names = facts.namesOf(facts.rows[i]);
  card.innerHTML = `<div class="kind"><i style="background:${facts.domains[facts.rows[i][0]].hue}"></i>${esc(names.domains)} · ${esc(names.kinds)}</div><div class="name">${esc(facts.rows[i][2])}</div>
    ${[['카테고리', names.cats], ['프로젝트', names.projects], ['관계 수', number(facts.rows[i][3])]].map(([label, value]) => `<div class="row"><span>${label}</span><b>${esc(value)}</b></div>`).join('')}`;
  const beside = (at, size, room) => (at + 16 + size > room - 8 ? at - 16 - size : at + 16);
  Object.assign(card.style, { left: `${beside(x, card.offsetWidth, innerWidth)}px`, top: `${beside(y, card.offsetHeight, innerHeight)}px` });
}

// ---- What can be done

function only(facets, i) {
  for (const facet of facets) filter.picked[facet].clear();
  if (i !== undefined) filter.picked[facets.at(-1)].add(Number(i));
  refresh({ fly: true });
}
const flip = (set, i) => (set.has(i) ? set.delete(i) : set.add(i));
function setMenu(isOpen, tab = view.tab) {
  const isOther = tab !== view.tab;
  document.body.classList.toggle('menu-open', isOpen);
  view.tab = tab;
  showPanel({ fromTop: isOther });
}
function setLines(lines) {
  view.lines = lines;
  galaxy.showEdges(lines);
  document.querySelectorAll('.reltog').forEach((toggle, type) => toggle.classList.toggle('on', lines[type]));
}
function setQuery(query) {
  filter.query = query;
  $('#searchInput').value = query;
}
function look(i) {
  openFact(i);
  galaxy.flyTo([i]);
}

const ACTIONS = {
  toggle(facet, i) { flip(filter.picked[facet], Number(i)); refresh({ fly: true }); },
  onlyDomain: (i) => only(['cats', 'domains'], i),
  onlyCat(i) { view.open.add(facts.cats[i].dom); only(['domains', 'cats'], i); },
  onlyProject: (i) => only(['projects'], i),
  connected() { filter.connected = !filter.connected; refresh({ fly: true }); },
  search(focus) { setQuery(''); refresh({ fly: true }); if (focus) $('#searchInput').focus(); },
  searchAll() { filter = { ...noFilter(), query: filter.query }; refresh({ fly: true }); },
  clear() { filter = noFilter(); setQuery(''); refresh({ fly: true }); },
  home() { closeFact(); ACTIONS.clear(); galaxy.goHome(); },
  menu: () => setMenu(!document.body.classList.contains('menu-open')),
  tab: (tab) => setMenu(true, tab),
  rail(tab) {
    const isShown = document.body.classList.contains('menu-open') && view.tab === tab;
    setMenu(!isShown, tab);
    if (!isShown && tab === 'results') $('#searchInput').focus();
  },
  expand(i) { flip(view.open, Number(i)); showPanel(); },
  more(i) { view.more.set(Number(i), (view.more.get(Number(i)) ?? 40) + 120); showPanel(); },
  find() { view.find = $('#mpSearch').value = ''; showPanel({ fromTop: true }); },
  unpick() { for (const facet of TABS[view.tab].facets) filter.picked[facet].clear(); refresh({ fly: true }); },
  line: (type) => setLines(view.lines.with(type, !view.lines[type])),
  lines: () => setLines(view.lines.every(Boolean) ? [...USUAL_LINES] : [true, true, true, true]),
  labels() { view.hasLabels = !view.hasLabels; sayState('#tgLabels', view.hasLabels, ['OFF', 'ON']); $('#overlay').style.display = view.hasLabels ? '' : 'none'; },
  ghosts() { view.hasGhosts = !view.hasGhosts; sayState('#tgGhost', view.hasGhosts, ['숨김', '흐리게']); refresh(); },
  open: (i) => look(Number(i)),
  close: closeFact,
};

let typing;
function searchFor(query) {
  clearTimeout(typing);
  filter.query = query;
  if (query.trim() && view.tab !== 'results') setMenu(true, 'results');
  refresh({ fly: query.trim() !== '' });
}

function listen() {
  document.addEventListener('click', ({ target }) => {
    const [name, ...given] = target.closest('[data-do]')?.dataset.do.split(' ') ?? [];
    ACTIONS[name]?.(...given);
  });
  $('#searchInput').addEventListener('input', ({ target }) => {
    clearTimeout(typing);
    $('#searchClear').classList.toggle('show', target.value !== '');
    typing = setTimeout(() => searchFor(target.value), 180);
  });
  $('#searchInput').addEventListener('keydown', ({ key, target }) => {
    if (key !== 'Enter') return;
    searchFor(target.value);
    if (found.hits.length > 0) look(found.hits[0]);
  });
  $('#mpSearch').addEventListener('input', ({ target }) => { view.find = target.value; showPanel({ fromTop: true }); });
  addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      $('#searchInput').select();
    } else if (event.key === 'Escape' && view.fact >= 0) closeFact();
    else if (['ArrowDown', 'ArrowUp'].includes(event.key) && view.tab === 'results' && found.hits.length > 0 && document.activeElement !== $('#mpSearch')) {
      event.preventDefault();
      const at = found.hits.indexOf(view.fact) + (event.key === 'ArrowDown' ? 1 : -1);
      look(found.hits[Math.min(found.hits.length - 1, Math.max(0, at))]);
      $('.sr-card.active')?.scrollIntoView({ block: 'nearest' });
    }
  });
  const tip = $('#railTip');
  document.querySelectorAll('#rail [data-tip]').forEach((icon) => {
    icon.addEventListener('mouseenter', () => { tip.textContent = icon.dataset.tip; tip.style.top = `${icon.getBoundingClientRect().top}px`; tip.classList.add('show'); });
    icon.addEventListener('mouseleave', () => tip.classList.remove('show'));
  });
}

try {
  facts = new Facts(await (await fetch(`data.json?t=${Date.now()}`)).json());
  document.body.classList.toggle('menu-open', innerWidth > 768);
  galaxy = new Galaxy($('#stage'), $('#overlay'), facts, { onHover: showHover, onPick: openFact });
  $('#stDomains').textContent = number(facts.meta.domains);
  $('#ftMeta').textContent = `${facts.meta.generated.slice(0, 10)} · ${number(facts.meta.facts)} facts · ${number(facts.projects.length)} projects`;
  document.querySelectorAll('#kindGroup .kpill').forEach((pill, i) => { pill.title = `${facts.kinds[i].name}: ${number(facts.kinds[i].facts)} facts`; });
  setLines(view.lines);
  listen();
  refresh();
  $('#boot').classList.add('hide');
} catch (error) {
  $('#boot').innerHTML = `<div class="bl failed">로드 실패</div><div class="bs">${esc(error.message)}</div>`;
  throw error;
}
