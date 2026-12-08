/* Demeisen CRM mobile (Phase 1 PWA): search, company and person pages, log an interaction, my actions.
   Plain script, no build step. Talks to the existing CRM API on the same address (crm.demeisen.io):
     GET  /api/data                 everything the person can see (held in memory only, never stored on the phone)
     POST /api/interactions         new interaction or intel, with any follow-up action
     PATCH /api/actions/:id         mark an action done
   Sign-in: the CRM's own sign-in (demeisen-auth, authorization code + PKCE), returning to this app's address (/m/). */
'use strict';

const CFG = window.CRM_CONFIG || null;
// This app's own path, e.g. /m/ (whatever folder index.html is served from).
const APP = location.pathname.replace(/[^/]*$/, '');
// Where the CRM API lives: the CRM's base path from its config ('/' on crm.demeisen.io).
const API = ((CFG && CFG.basePath) || '/').replace(/\/?$/, '/');
const DRAFT_KEY = 'crm-m-draft';   // the one thing kept on the phone: an unsent log entry, removed once it is saved
const FORMATS = ['Meeting', 'Call', 'Coffee', 'Drink', 'Email', 'Messaging', 'Intro', 'Conference', 'Event', 'Feedback', 'Other'];
const STALE_MS = 5 * 60 * 1000;    // reload data when the app comes back after this long

const AUTH = CFG ? DemeisenAuth({ authDomain: CFG.authDomain, clientId: CFG.clientId, authorizeUrl: CFG.authorizeUrl,
  tokenUrl: CFG.tokenUrl, logoutUrl: CFG.logoutUrl, storageKey: 'crm-m-id-token', pkceKey: 'crm-m-pkce',
  redirectUri: location.origin + APP }) : null;

let db = null, loadedAt = 0, me = null;
const view = document.getElementById('view');

/* ---------- Helpers ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => iso(new Date());
const addDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };
const fmt = s => s ? new Date(s.slice(0, 10) + 'T00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
const daysFrom = s => Math.round((new Date(s + 'T00:00') - new Date(today() + 'T00:00')) / 864e5);
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const byId = (arr, id) => (arr || []).find(x => x.id === id);
const company = id => byId(db.companies, id);
const person = id => byId(db.people, id);
const demeisenPeople = () => db.people.filter(p => company(p.companyId)?.type === 'Demeisen').sort((a, b) => a.name.localeCompare(b.name));
const pillCls = t => ({ Investor: 'inv', Consultant: 'inv', 'Prime CI': 'ci', 'Third Party Marketer': 'ci', 'Prior Colleague': 'ci',
  'Friendly LP': 'ci', Demeisen: 'dem', Other: 'oth' }[t] || 'oth');
const telHref = s => 'tel:' + String(s).replace(/[^\d+]/g, '');
const safeUrl = u => /^https:\/\//i.test(u || '') ? u : '';

let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}
function highlight(text, q) {
  const s = esc(text); if (!q) return s;
  const i = norm(text).indexOf(norm(q));
  if (i < 0 || norm(text).length !== String(text).length) return s;
  return esc(text.slice(0, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length));
}

/* ---------- Network ---------- */
function setOnline() { document.getElementById('net').hidden = navigator.onLine; }
addEventListener('online', setOnline); addEventListener('offline', setOnline);

async function api(method, path, body) {
  const t = AUTH.idToken();
  if (!t) { await AUTH.signIn(); throw new Error('Signing in again.'); }
  let r;
  try {
    r = await fetch(API + path.replace(/^\//, ''), { method, cache: 'no-store',
      headers: { authorization: `Bearer ${t}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
  } catch (e) { const err = new Error('No connection.'); err.offline = true; throw err; }
  if (r.status === 401) { AUTH.forget(); await AUTH.signIn(); throw new Error('Signing in again.'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error || 'Something went wrong.'); e.status = r.status; throw e; }
  return data;
}

async function loadData() {
  const btn = document.getElementById('refresh');
  btn.classList.add('spin');
  try {
    db = await api('GET', '/api/data');
    loadedAt = Date.now();
    const email = norm(AUTH.email());
    me = demeisenPeople().find(p => norm(p.email) === email) || null;
  } finally { btn.classList.remove('spin'); }
}

/* ---------- Routing ---------- */
const ROUTES = [
  [/^\/?$/, renderSearch, 'search'],
  [/^\/co\/(\d+)$/, m => renderCompany(+m[1]), 'search'],
  [/^\/p\/(\d+)$/, m => renderPerson(+m[1]), 'search'],
  [/^\/log$/, (m, q) => renderLog(q), 'log'],
  [/^\/actions$/, renderActions, 'actions']
];
let lastSearch = '';
function route() {
  if (!db) return;
  const [path, qs] = (location.hash.slice(1) || '/').split('?');
  const q = new URLSearchParams(qs || '');
  const hit = ROUTES.map(r => ({ r, m: path.match(r[0]) })).find(x => x.m) || { r: ROUTES[0], m: [] };
  document.querySelectorAll('.m-tabs a').forEach(a => a.toggleAttribute('aria-current', a.dataset.tab === hit.r[2]));
  document.querySelectorAll('.m-tabs a[aria-current]').forEach(a => a.setAttribute('aria-current', 'page'));
  hit.r[1](hit.m, q);
  if (hit.r[2] !== 'search' || path !== '/') window.scrollTo(0, 0);
}
addEventListener('hashchange', route);

/* ---------- Search (home) ---------- */
function searchHits(q) {
  const n = norm(q).trim();
  if (!n) return [];
  const words = n.split(/\s+/);
  const has = hay => words.every(w => hay.includes(w));
  const cos = db.companies.filter(c => has(norm(`${c.name} ${c.type} ${c.stage}`)))
    .map(c => ({ kind: 'co', c, starts: norm(c.name).startsWith(n) }));
  const ppl = db.people.filter(p => has(norm(`${p.name} ${p.email} ${p.personalEmail} ${p.title} ${company(p.companyId)?.name || ''}`)))
    .map(p => ({ kind: 'p', p, starts: norm(p.name).startsWith(n) || norm(p.name).split(' ').some(w => w.startsWith(words[0])) }));
  return [...cos, ...ppl].sort((a, b) => (b.starts - a.starts) || (a.kind === 'co' ? a.c.name : a.p.name).localeCompare(b.kind === 'co' ? b.c.name : b.p.name)).slice(0, 40);
}
function hitRow(h, q) {
  if (h.kind === 'co') return `<li><a class="m-row" href="#/co/${h.c.id}"><div class="m-main"><div class="m-title">${highlight(h.c.name, q)}</div>
    <div class="m-meta">${esc(h.c.type)}${h.c.stage ? ' · ' + esc(h.c.stage) : ''}</div></div><span class="m-kind">Company</span></a></li>`;
  const co = company(h.p.companyId);
  return `<li><a class="m-row" href="#/p/${h.p.id}"><div class="m-main"><div class="m-title">${highlight(h.p.name, q)}</div>
    <div class="m-meta">${esc([h.p.title, co?.name].filter(Boolean).join(' · ') || h.p.email)}</div></div><span class="m-kind">Person</span></a></li>`;
}
function renderSearch() {
  view.innerHTML = `<div class="m-search"><input type="search" id="q" placeholder="Search companies and people" autocomplete="off"
    autocapitalize="off" spellcheck="false" enterkeyhint="search" value="${esc(lastSearch)}" aria-label="Search"></div><div id="results"></div>`;
  const input = view.querySelector('#q'), out = view.querySelector('#results');
  const draw = () => {
    lastSearch = input.value;
    const q = input.value.trim();
    if (!q) { out.innerHTML = homeLists(); return; }
    const hits = searchHits(q);
    out.innerHTML = hits.length ? `<ul class="m-list">${hits.map(h => hitRow(h, q)).join('')}</ul>`
      : `<p class="m-empty">Nothing matches “${esc(q)}”.</p>`;
  };
  input.addEventListener('input', draw);
  draw();
  if (!lastSearch) input.focus({ preventScroll: true });
}
function homeLists() {
  const mine = openActions(true).slice(0, 5);
  const recent = [...db.interactions].sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id).slice(0, 8);
  return (me ? `<h2 class="m-h">My open actions</h2>${mine.length ? `<ul class="m-list">${mine.map(actionRow).join('')}</ul>` : '<p class="m-empty">None. Nice.</p>'}` : '')
    + `<h2 class="m-h">Latest entries</h2><ul class="m-list">${recent.map(i => `<li>${ixCard(i, { showCo: true })}</li>`).join('')}</ul>`;
}

/* ---------- Company ---------- */
function renderCompany(id) {
  const c = company(id);
  if (!c) { view.innerHTML = '<p class="m-empty">That company is not in the CRM. Pull to refresh or go back.</p>'; return; }
  const people = db.people.filter(p => p.companyId === id).sort((a, b) => a.name.localeCompare(b.name));
  const ixs = db.interactions.filter(i => i.companyId === id || i.viaId === id).sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  const ixIds = new Set(ixs.map(i => i.id));
  const acts = db.actions.filter(a => a.status === 'Open' && ixIds.has(a.interactionId)).sort(byDue);
  view.innerHTML = `<div class="m-head"><h1>${esc(c.name)}</h1>
      <div class="m-pills"><span class="pill ${pillCls(c.type)}">${esc(c.type)}</span>${c.stage ? `<span class="pill open">${esc(c.stage)}</span>` : ''}
      ${c.investorType ? `<span class="pill oth">${esc(c.investorType)}</span>` : ''}</div></div>
    <a class="btn primary-wide" href="#/log?co=${c.id}">Log interaction</a>
    ${c.notes ? `<h2 class="m-h">Notes</h2><div class="m-list"><div class="m-ix clamp"><p class="m-desc">${esc(c.notes)}</p>${moreBtn(c.notes)}</div></div>` : ''}
    <h2 class="m-h">People (${people.length})</h2>
    ${people.length ? `<ul class="m-list">${people.map(personRow).join('')}</ul>` : '<p class="m-empty">No people yet. Add them in the full CRM.</p>'}
    ${acts.length ? `<h2 class="m-h">Open actions</h2><ul class="m-list">${acts.map(actionRow).join('')}</ul>` : ''}
    <h2 class="m-h">Interactions (${ixs.length})</h2>
    ${ixs.length ? `<ul class="m-list">${ixs.slice(0, 30).map(i => `<li>${ixCard(i, {})}</li>`).join('')}</ul>` : '<p class="m-empty">Nothing logged yet.</p>'}
    ${ixs.length > 30 ? '<p class="m-empty">Older entries are in the full CRM.</p>' : ''}`;
  wireCards();
}
function personRow(p) {
  return `<li><div class="m-row"><a class="m-main m-plain" href="#/p/${p.id}">
    <div class="m-title">${esc(p.name)}</div><div class="m-meta">${esc(p.title || p.email || '')}</div></a>
    <div class="m-quick">${p.phone ? `<a href="${esc(telHref(p.phone))}" aria-label="Call ${esc(p.name)}">&#x260E;</a>` : ''}
    ${p.email ? `<a href="mailto:${esc(p.email)}" aria-label="Email ${esc(p.name)}">&#x2709;</a>` : ''}</div></div></li>`;
}

/* ---------- Person ---------- */
function renderPerson(id) {
  const p = person(id);
  if (!p) { view.innerHTML = '<p class="m-empty">That person is not in the CRM.</p>'; return; }
  const co = company(p.companyId);
  const ixs = db.interactions.filter(i => i.people.includes(id)).sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  const li = safeUrl(p.linkedin);
  view.innerHTML = `<div class="m-head"><h1>${esc(p.name)}</h1>
      <div class="m-meta">${esc(p.title)}${p.title && co ? ' · ' : ''}${co ? `<a href="#/co/${co.id}">${esc(co.name)}</a>` : ''}</div></div>
    <div class="m-buttons">
      ${p.phone ? `<a class="btn ghost" href="${esc(telHref(p.phone))}">Call</a><a class="btn ghost" href="sms:${esc(String(p.phone).replace(/[^\d+]/g, ''))}">Text</a>` : ''}
      ${p.email ? `<a class="btn ghost" href="mailto:${esc(p.email)}">Email</a>` : ''}
      ${li ? `<a class="btn ghost" href="${esc(li)}" target="_blank" rel="noopener noreferrer">LinkedIn</a>` : ''}
    </div>
    <a class="btn primary-wide" href="#/log?co=${p.companyId || ''}&p=${p.id}">Log interaction</a>
    <h2 class="m-h">Details</h2><ul class="m-list">
      ${p.email ? `<li class="m-row"><div class="m-main"><div class="m-meta">Email</div>${esc(p.email)}</div></li>` : ''}
      ${p.personalEmail ? `<li class="m-row"><div class="m-main"><div class="m-meta">Personal email</div>${esc(p.personalEmail)}</div></li>` : ''}
      ${p.phone ? `<li class="m-row"><div class="m-main"><div class="m-meta">Phone</div>${esc(p.phone)}</div></li>` : ''}
      ${p.notes ? `<li><div class="m-ix clamp"><div class="m-meta">Notes</div><p class="m-desc">${esc(p.notes)}</p>${moreBtn(p.notes)}</div></li>` : ''}
    </ul>
    <h2 class="m-h">Interactions (${ixs.length})</h2>
    ${ixs.length ? `<ul class="m-list">${ixs.slice(0, 30).map(i => `<li>${ixCard(i, { showCo: true })}</li>`).join('')}</ul>` : '<p class="m-empty">Not in any logged interaction yet.</p>'}`;
  wireCards();
}

/* ---------- Interaction card ---------- */
const moreBtn = text => (String(text).length > 220 || String(text).split('\n').length > 4) ? '<button type="button" class="m-more">Show more</button>' : '';
function ixCard(i, { showCo }) {
  const co = company(i.companyId), by = person(i.recordedBy);
  const names = i.people.map(person).filter(Boolean).filter(p => company(p.companyId)?.type !== 'Demeisen').map(p => p.name);
  return `<div class="m-ix clamp"><div class="m-ix-head"><span class="mono">${fmt(i.date)}</span>
      <span class="pill ${i.type === 'Intel' ? 'intel' : 'ixn'}">${esc(i.type)}</span>${i.format ? `<span>${esc(i.format)}</span>` : ''}
      ${showCo && co ? `<a href="#/co/${co.id}">${esc(co.name)}</a>` : ''}</div>
    <p class="m-desc">${esc(i.desc)}</p>${moreBtn(i.desc)}
    ${i.next ? `<p class="m-next"><b>Next:</b> ${esc(i.next)}</p>` : ''}
    <div class="m-meta m-by">${names.length ? 'With ' + esc(names.join(', ')) + ' · ' : ''}${by ? 'by ' + esc(by.name) : ''}</div></div>`;
}
function wireCards() {
  view.querySelectorAll('.m-more').forEach(b => b.addEventListener('click', () => {
    const card = b.closest('.m-ix'); const open = card.classList.toggle('clamp');
    b.textContent = open ? 'Show more' : 'Show less';
  }));
  wireDone();
}

/* ---------- Actions ---------- */
const byDue = (a, b) => (a.due || '9999').localeCompare(b.due || '9999') || a.id - b.id;
function openActions(mineOnly) {
  return db.actions.filter(a => a.status === 'Open' && (!mineOnly || (me && a.ownerId === me.id))).sort(byDue);
}
function actionRow(a) {
  const ix = byId(db.interactions, a.interactionId), co = ix && company(ix.companyId), owner = person(a.ownerId);
  const d = a.due ? daysFrom(a.due) : null;
  const due = a.due ? (d < 0 ? `Overdue · ${fmt(a.due)}` : d === 0 ? 'Due today' : `Due ${fmt(a.due)}`) : 'No due date';
  return `<li class="m-act"><div class="m-main"><div>${esc(a.desc)}</div>
    <div class="m-due ${d !== null && d < 0 ? 'over' : ''}">${due}${co ? ` · <a href="#/co/${co.id}">${esc(co.name)}</a>` : ''}${owner && owner.id !== me?.id ? ' · ' + esc(owner.name) : ''}</div></div>
    <button type="button" class="m-done" data-done="${a.id}">Done</button></li>`;
}
let actionsScope = 'mine';
function renderActions() {
  const list = openActions(actionsScope === 'mine');
  view.innerHTML = `<div class="m-seg" role="group" aria-label="Whose actions">
      <button type="button" data-scope="mine" aria-pressed="${actionsScope === 'mine'}">Mine</button>
      <button type="button" data-scope="all" aria-pressed="${actionsScope === 'all'}">Everyone</button></div>
    ${actionsScope === 'mine' && !me ? `<p class="m-empty">Your sign-in (${esc(AUTH.email())}) doesn't match a Demeisen person in the CRM, so “Mine” is empty.</p>` : ''}
    <h2 class="m-h">Open (${list.length})</h2>
    ${list.length ? `<ul class="m-list">${list.map(actionRow).join('')}</ul>` : '<p class="m-empty">No open actions.</p>'}
    <div class="m-signout">Signed in as ${esc(AUTH.email() || '')} · <button type="button" id="signout">Sign out</button></div>`;
  view.querySelectorAll('[data-scope]').forEach(b => b.addEventListener('click', () => { actionsScope = b.dataset.scope; renderActions(); }));
  view.querySelector('#signout').addEventListener('click', () => { localStorage.removeItem(DRAFT_KEY); AUTH.signOut(); });
  wireDone();
}
function wireDone() {
  view.querySelectorAll('[data-done]').forEach(b => b.addEventListener('click', async () => {
    const a = byId(db.actions, +b.dataset.done); if (!a) return;
    b.disabled = true; b.textContent = '…';
    try {
      await api('PATCH', `/api/actions/${a.id}`, { status: 'Done', expectedValidFrom: a.validFrom });
      toast('Marked done');
      await loadData(); route();
    } catch (e) {
      toast(e.offline ? 'No connection. Try again when you have signal.' : e.message);
      b.disabled = false; b.textContent = 'Done';
      if (e.status === 409) { await loadData().catch(() => {}); route(); }
    }
  }));
}

/* ---------- Log an interaction ---------- */
function readDraft() { try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch (e) { return null; } }
function renderLog(q) {
  const draft = readDraft();
  const pre = { type: 'Interaction', date: today(), companyId: +q.get('co') || null, format: 'Meeting',
    people: [...new Set([me?.id, +q.get('p') || null].filter(Boolean))], desc: '', next: '', act: '', due: '', ownerId: me?.id || null };
  const fromDraft = !!draft && !q.get('co') && !q.get('p');
  const s = fromDraft ? { ...pre, ...draft } : { ...pre };

  view.innerHTML = `<form class="m-form" id="logf" novalidate>
    ${draft ? `<div class="m-draft"><span>${fromDraft ? 'Unsent draft restored.' : 'You have an unsent draft.'}</span>
      <span>${fromDraft ? '' : '<button type="button" id="usedraft">Open it</button> · '}<button type="button" id="dropdraft">Discard</button></span></div>` : ''}
    <div class="field"><div class="m-seg" role="group" aria-label="Entry type">
      <button type="button" data-type="Interaction">Interaction</button><button type="button" data-type="Intel">Intel</button></div></div>
    <div class="field"><label class="lbl">Company <em id="co-req">(required)</em></label><div class="m-picker" id="copick"></div></div>
    <div class="m-row2">
      <div class="field"><label class="lbl" for="date">Date</label><input type="date" id="date" max="${addDays(7)}" required></div>
      <div class="field" id="fmt-field"><label class="lbl" for="format">Format</label><select id="format">${FORMATS.map(f => `<option>${f}</option>`).join('')}</select></div>
    </div>
    <div class="field"><span class="lbl">Who was there</span><div class="m-chips" id="people"></div></div>
    <div class="field"><label class="lbl" for="desc">What happened <em>(required)</em></label>
      <textarea id="desc" rows="6" placeholder="Key points, their interest, concerns, timing…" autocapitalize="sentences"></textarea></div>
    <div class="field"><label class="lbl" for="next">Next steps</label><textarea id="next" rows="2" class="m-short"></textarea></div>
    <details class="m-follow" ${s.act ? 'open' : ''}><summary>Add a follow-up action</summary>
      <div class="field"><label class="lbl" for="act">Action</label><input id="act" type="text" placeholder="e.g. Send DDQ"></div>
      <div class="m-row2"><div class="field"><label class="lbl" for="due">Due</label><input type="date" id="due">
        <div class="m-dates"><button type="button" data-due="1">Tomorrow</button><button type="button" data-due="7">1 week</button><button type="button" data-due="14">2 weeks</button></div></div>
      <div class="field"><label class="lbl" for="owner">Owner</label><select id="owner">${demeisenPeople().map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></div></div>
    </details>
    <p class="form-error" id="err" role="alert"></p>
    <div class="m-sticky-save"><button type="submit" class="btn primary-wide" id="save">Save to CRM</button></div>
  </form>`;

  const f = view.querySelector('#logf'), $ = sel => f.querySelector(sel);
  $('#date').value = s.date; $('#format').value = FORMATS.includes(s.format) ? s.format : 'Other';
  $('#desc').value = s.desc; $('#next').value = s.next; $('#act').value = s.act; $('#due').value = s.due;
  if (s.ownerId) $('#owner').value = String(s.ownerId);

  const state = { type: s.type, companyId: s.companyId, people: new Set(s.people) };
  const save = () => {
    const d = collect();
    const blank = !d.desc && !d.next && !d.act && !d.companyId;
    if (blank) localStorage.removeItem(DRAFT_KEY); else localStorage.setItem(DRAFT_KEY, JSON.stringify(d));
  };
  const collect = () => ({ type: state.type, date: $('#date').value, companyId: state.companyId, format: $('#format').value,
    people: [...state.people], desc: $('#desc').value.trim(), next: $('#next').value.trim(),
    act: $('#act').value.trim(), due: $('#due').value, ownerId: +$('#owner').value || null });

  // Entry type
  const drawType = () => {
    f.querySelectorAll('[data-type]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.type === state.type)));
    $('#fmt-field').hidden = state.type === 'Intel';
    $('#co-req').textContent = state.type === 'Intel' ? '(optional for intel)' : '(required)';
  };
  f.querySelectorAll('[data-type]').forEach(b => b.addEventListener('click', () => { state.type = b.dataset.type; drawType(); save(); }));
  drawType();

  // Company picker: type to search, tap to choose.
  const pick = $('#copick');
  const drawPicker = () => {
    const c = company(state.companyId);
    if (c) {
      pick.innerHTML = `<div class="m-picked"><b>${esc(c.name)}</b><button type="button" id="co-change">Change</button></div>`;
      pick.querySelector('#co-change').addEventListener('click', () => { state.companyId = null; drawPicker(); drawPeople(); save(); pick.querySelector('input').focus(); });
      return;
    }
    pick.innerHTML = `<input type="search" id="co-q" placeholder="Start typing a company" autocomplete="off" autocapitalize="off" spellcheck="false"><ul class="m-options" id="co-opts" hidden></ul>`;
    const inp = pick.querySelector('#co-q'), opts = pick.querySelector('#co-opts');
    inp.addEventListener('input', () => {
      const n = norm(inp.value).trim();
      const list = n ? db.companies.filter(c => c.type !== 'Demeisen' && norm(c.name).includes(n))
        .sort((a, b) => (norm(b.name).startsWith(n) - norm(a.name).startsWith(n)) || a.name.localeCompare(b.name)).slice(0, 12) : [];
      opts.hidden = !list.length;
      opts.innerHTML = list.map(c => `<li><button type="button" data-co="${c.id}">${esc(c.name)} <span class="muted">· ${esc(c.type)}</span></button></li>`).join('');
    });
    opts.addEventListener('click', e => {
      const b = e.target.closest('[data-co]'); if (!b) return;
      state.companyId = +b.dataset.co; drawPicker(); drawPeople(); save();
    });
  };

  // People: the company's people and Demeisen staff, as toggle chips.
  const drawPeople = () => {
    const theirs = state.companyId ? db.people.filter(p => p.companyId === state.companyId) : [];
    const ours = demeisenPeople();
    const extra = [...state.people].map(person).filter(p => p && !theirs.includes(p) && !ours.includes(p));
    const chip = (p, cls) => `<button type="button" class="m-chip ${cls}" data-p="${p.id}" aria-pressed="${state.people.has(p.id)}">${esc(p.name)}</button>`;
    $('#people').innerHTML = [...theirs.sort((a, b) => a.name.localeCompare(b.name)).map(p => chip(p, '')), ...extra.map(p => chip(p, '')), ...ours.map(p => chip(p, 'dem'))].join('')
      || '<span class="muted">Choose a company to see its people.</span>';
  };
  $('#people').addEventListener('click', e => {
    const b = e.target.closest('[data-p]'); if (!b) return;
    const id = +b.dataset.p;
    state.people.has(id) ? state.people.delete(id) : state.people.add(id);
    b.setAttribute('aria-pressed', String(state.people.has(id))); save();
  });

  f.querySelectorAll('[data-due]').forEach(b => b.addEventListener('click', () => { $('#due').value = addDays(+b.dataset.due); save(); }));
  f.addEventListener('input', save); f.addEventListener('change', save);
  view.querySelector('#dropdraft')?.addEventListener('click', () => { localStorage.removeItem(DRAFT_KEY); renderLog(q); });
  view.querySelector('#usedraft')?.addEventListener('click', () => { location.hash = '#/log'; });

  drawPicker(); drawPeople();

  f.addEventListener('submit', async e => {
    e.preventDefault();
    const d = collect(), err = $('#err'); err.textContent = '';
    if (state.type === 'Interaction' && !d.companyId) { err.textContent = 'Choose the company this interaction was with.'; return; }
    if (!d.desc) { err.textContent = 'Write a line on what happened.'; $('#desc').focus(); return; }
    if (!d.date) { err.textContent = 'Choose a date.'; return; }
    const payload = { type: d.type, date: d.date, companyId: d.companyId, viaId: null,
      format: d.type === 'Interaction' ? d.format : 'Feedback', desc: d.desc, next: d.next,
      recordedBy: me?.id || null, people: d.people,
      actions: d.act ? [{ desc: d.act, due: d.due || null, ownerId: d.ownerId }] : [] };
    const btn = $('#save'); btn.disabled = true; btn.textContent = 'Saving…';
    try {
      await api('POST', '/api/interactions', payload);
      localStorage.removeItem(DRAFT_KEY);
      toast('Saved to the CRM');
      await loadData();
      location.hash = d.companyId ? `#/co/${d.companyId}` : '#/';
    } catch (ex) {
      save();
      err.textContent = ex.offline ? 'No connection. Your entry is kept on this phone; tap Save again when you have signal.' : ex.message;
      btn.disabled = false; btn.textContent = 'Save to CRM';
    }
  });
}

/* ---------- Start ---------- */
document.getElementById('refresh').addEventListener('click', async () => {
  try { await loadData(); route(); toast('Up to date'); } catch (e) { toast(e.offline ? 'No connection.' : e.message); }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && db && Date.now() - loadedAt > STALE_MS && navigator.onLine) loadData().then(route).catch(() => {});
});

async function start() {
  setOnline();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { scope: APP }).catch(() => {});
  if (!AUTH) {
    view.innerHTML = `<p class="m-empty">Can't reach the CRM. Check your connection, then <a href="${esc(APP)}">try again</a>.</p>`;
    return;
  }
  try {
    await AUTH.finishSignIn();
    if (!AUTH.idToken()) { view.innerHTML = '<p class="m-empty">Signing in…</p>'; await AUTH.signIn(); return; }
    await loadData();
    route();
  } catch (e) {
    view.innerHTML = `<p class="m-empty">${esc(e.offline ? "Can't reach the CRM. Check your connection." : e.message)} <a href="${esc(APP)}">Try again</a></p>`;
  }
}
start();
