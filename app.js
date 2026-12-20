'use strict';

// Feeds are configured in feeds.config.json. In production, GitHub Actions
// fetches them server-side into data/feeds.json (see scripts/fetch_feeds.py),
// so the browser makes a single same-origin request. If that snapshot is
// missing (e.g. local dev), we fall back to fetching live through a CORS proxy.
const SNAPSHOT_URL = 'data/feeds.json';
const CONFIG_URL = 'feeds.config.json';
const PROXY = 'https://api.allorigins.win/raw?url=';
const LIVE_TIMEOUT_MS = 15000;
const AUTO_REFRESH_MS = 10 * 60 * 1000;
const MAX_ITEMS = 20;
const VISIBLE_PER_CARD = 5;   // items shown per source box before scrolling

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem('rss.' + key); return v === null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('rss.' + key, JSON.stringify(value)); } catch { /* private mode */ }
  },
};

const state = {
  feeds: [],              // [{name, url, category, items, error}]
  generatedAt: null,      // Date of the snapshot
  source: null,           // 'snapshot' | 'live'
  filter: store.get('filter', 'all'),
  view: store.get('view', 'sources'),
  compact: store.get('compact', false),
  query: '',
  loading: false,
  lastLoad: 0,
  // Items newer than the previous visit get a "new" marker.
  seenBefore: store.get('lastSeen', null),
};

const $ = (sel) => document.querySelector(sel);

// ---------- Data loading ----------

async function fetchWithTimeout(url, ms, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('timeout');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function loadSnapshot() {
  const res = await fetchWithTimeout(SNAPSHOT_URL, 10000, { cache: 'no-cache' });
  const data = await res.json();
  return { feeds: data.feeds, generatedAt: new Date(data.generatedAt) };
}

function textOf(el, ...names) {
  for (const name of names) {
    for (const c of el.children) {
      if (c.localName === name && c.textContent.trim()) return c.textContent.trim();
    }
  }
  return '';
}

function linkOf(el) {
  let alt = '';
  for (const c of el.children) {
    if (c.localName !== 'link') continue;
    if (c.textContent.trim()) return c.textContent.trim();
    const href = c.getAttribute('href');
    if (href && (c.getAttribute('rel') || 'alternate') === 'alternate') return href;
    alt = alt || href || '';
  }
  return alt || textOf(el, 'guid', 'id');
}

// DOMParser in text/html mode never runs scripts nor loads images,
// unlike assigning to a live element's innerHTML.
const htmlParser = new DOMParser();
function htmlToText(html) {
  if (!html) return '';
  const doc = htmlParser.parseFromString(html, 'text/html');
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
}

function parseXmlFeed(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('invalid XML');
  const entries = [...doc.getElementsByTagName('*')].filter(e => e.localName === 'item' || e.localName === 'entry');
  return entries.map(e => {
    let description = htmlToText(textOf(e, 'description', 'summary', 'content', 'encoded'));
    if (description.startsWith('Article URL:')) description = '';
    const d = new Date(textOf(e, 'pubDate', 'published', 'updated', 'date'));
    return {
      title: htmlToText(textOf(e, 'title')) || '(untitled)',
      link: linkOf(e),
      description: description.length > 280 ? description.slice(0, 280).replace(/\s+\S*$/, '') + '…' : description,
      date: isNaN(d) ? null : d.toISOString(),
    };
  })
    .filter(i => /^https?:\/\//.test(i.link))
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
    .slice(0, MAX_ITEMS);
}

async function loadLive() {
  const res = await fetchWithTimeout(CONFIG_URL, 10000, { cache: 'no-cache' });
  const config = await res.json();
  // Show the sections immediately, then fill each one as soon as it arrives.
  state.feeds = config.map(f => ({ ...f, items: [], error: null, pending: true }));
  render();
  await Promise.all(state.feeds.map(async (feed) => {
    try {
      const r = await fetchWithTimeout(PROXY + encodeURIComponent(feed.url), LIVE_TIMEOUT_MS);
      feed.items = parseXmlFeed(await r.text());
    } catch (err) {
      feed.error = err.message;
    }
    feed.pending = false;
    render();
  }));
  return { feeds: state.feeds, generatedAt: new Date() };
}

async function load() {
  if (state.loading) return;           // never run two loads at once
  state.loading = true;
  setStatus('Updating…');
  $('#refresh').disabled = true;
  try {
    let result;
    try {
      result = await loadSnapshot();
      state.source = 'snapshot';
    } catch (err) {
      console.info('No snapshot available, fetching feeds live:', err.message);
      state.source = 'live';
      result = await loadLive();
    }
    state.feeds = result.feeds;
    state.generatedAt = result.generatedAt;
    state.lastLoad = Date.now();
  } catch (err) {
    console.error(err);
    if (!state.feeds.length) {
      $('#feeds').replaceChildren(el('div', 'notice error', `Could not load feeds (${err.message}).`));
    }
  } finally {
    state.loading = false;
    $('#refresh').disabled = false;
    render();
  }
}

// ---------- Rendering ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' });
function relativeTime(date) {
  if (!date || isNaN(date)) return '';
  const sec = (date - Date.now()) / 1000;
  const abs = Math.abs(sec);
  if (abs < 60) return 'just now';
  if (abs < 3600) return rtf.format(Math.round(sec / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(sec / 3600), 'hour');
  if (abs < 7 * 86400) return rtf.format(Math.round(sec / 86400), 'day');
  return date.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short',
    year: date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
  });
}

function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function matchesQuery(item, q) {
  return !q || item.title.toLowerCase().includes(q) || item.description.toLowerCase().includes(q);
}

function renderItem(item, feedName) {
  const date = item.date ? new Date(item.date) : null;
  const li = el('li', 'item');
  if (date && state.seenBefore && date > new Date(state.seenBefore)) li.classList.add('is-new');

  const a = el('a', 'item-title', item.title);
  a.href = item.link;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  li.append(a);

  const meta = el('div', 'item-meta');
  if (feedName) meta.append(el('span', 'badge', feedName));
  if (date) {
    const t = el('time', null, relativeTime(date));
    t.dateTime = item.date;
    t.title = date.toLocaleString();
    meta.append(t);
  }
  const domain = domainOf(item.link);
  if (domain) meta.append(el('span', 'domain', domain));
  li.append(meta);

  if (item.description) li.append(el('p', 'item-desc', item.description));
  return li;
}

function renderFeedCard(feed, items) {
  const card = el('section', 'card');
  card.dataset.feed = feed.name;
  const head = el('header', 'card-head');
  head.append(el('h2', null, feed.name));
  head.append(el('span', 'count', feed.pending ? '…' : String(items.length)));
  card.append(head);

  if (feed.pending) {
    card.append(el('div', 'notice', 'Loading…'));
  } else if (feed.error) {
    card.append(el('div', 'notice error', `Could not load this feed (${feed.error}).`));
  } else if (!items.length) {
    card.append(el('div', 'notice', state.query ? 'No match.' : 'No items.'));
  } else {
    const ul = el('ul', 'items scroll');
    for (const item of items) ul.append(renderItem(item));
    card.append(ul);
  }
  return card;
}

function render() {
  const q = state.query.trim().toLowerCase();
  const visible = state.feeds.filter(f => state.filter === 'all' || f.category === state.filter);
  const container = $('#feeds');
  const frag = document.createDocumentFragment();
  let count = 0;

  container.className = state.view === 'timeline' ? 'timeline' : 'grid';

  if (state.view === 'timeline') {
    const all = [];
    for (const f of visible) for (const i of f.items) if (matchesQuery(i, q)) all.push([i, f.name]);
    all.sort((a, b) => (b[0].date || '').localeCompare(a[0].date || ''));
    count = all.length;
    const ul = el('ul', 'items card');
    for (const [item, name] of all) ul.append(renderItem(item, name));
    if (all.length) frag.append(ul);
    const failed = visible.filter(f => f.error);
    if (failed.length) {
      frag.prepend(el('div', 'notice error', `Unavailable: ${failed.map(f => f.name).join(', ')}`));
    }
  } else {
    for (const f of visible) {
      const items = f.items.filter(i => matchesQuery(i, q));
      count += items.length;
      if (q && !items.length) continue;
      frag.append(renderFeedCard(f, items));
    }
  }
  if (!frag.childNodes.length && !state.loading) frag.append(el('div', 'notice', 'Nothing to show.'));
  // Keep each box's scroll position across re-renders (auto-refresh, clock tick).
  const scrolls = new Map();
  for (const ul of container.querySelectorAll('.card[data-feed] .scroll')) {
    if (ul.scrollTop) scrolls.set(ul.closest('.card').dataset.feed, ul.scrollTop);
  }
  container.replaceChildren(frag);
  fitCards();
  for (const ul of container.querySelectorAll('.card[data-feed] .scroll')) {
    const top = scrolls.get(ul.closest('.card').dataset.feed);
    if (top) ul.scrollTop = top;
  }

  renderControls();
  if (!state.loading) {
    const when = state.generatedAt ? relativeTime(state.generatedAt) : '';
    setStatus(`${count} items · ${visible.length} feeds${when ? ` · updated ${when}` : ''}${state.source === 'live' ? ' (live)' : ''}`);
  }
}

function renderControls() {
  const categories = ['all', ...new Set(state.feeds.map(f => f.category))];
  if (!categories.includes(state.filter)) state.filter = 'all';
  const wrap = $('#filters');
  if (wrap.dataset.cats !== categories.join()) {
    wrap.dataset.cats = categories.join();
    wrap.replaceChildren(...categories.map(c => {
      const b = el('button', 'chip', c);
      b.type = 'button';
      b.dataset.filter = c;
      return b;
    }));
  }
  for (const b of wrap.children) b.setAttribute('aria-pressed', String(b.dataset.filter === state.filter));
  for (const b of document.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === state.view));
  $('#compact').setAttribute('aria-pressed', String(state.compact));
  document.body.classList.toggle('compact', state.compact);
  fitCards();
}

// All source boxes get the same height: enough for the first VISIBLE_PER_CARD
// items of the tallest box (titles wrap to 1–3 lines); the rest scrolls inside.
function fitCards() {
  const container = $('#feeds');
  const lists = [...container.querySelectorAll('.card .scroll')];
  const tops = lists.map(ul => ul.scrollTop);
  container.style.removeProperty('--list-h');   // measure natural heights
  if (state.view !== 'sources' || !lists.length) return;
  let height = 0;
  for (const ul of lists) {
    const items = ul.children;
    const h = items.length > VISIBLE_PER_CARD
      ? items[VISIBLE_PER_CARD].offsetTop - items[0].offsetTop
      : ul.scrollHeight;
    height = Math.max(height, h);
  }
  container.style.setProperty('--list-h', `${height}px`);
  lists.forEach((ul, i) => {
    ul.scrollTop = tops[i];
    ul.classList.toggle('has-more', ul.scrollHeight > ul.clientHeight + 1);
  });
}

function setStatus(text) { $('#status').textContent = text; }

// ---------- Theme & events ----------

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', theme === 'dark' ? '#2a2c34' : '#ffffff');
  $('#theme').textContent = theme === 'dark' ? '☀︎' : '☾';
  $('#theme').setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
}

function init() {
  applyTheme(document.documentElement.dataset.theme);

  $('#theme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    store.set('theme', next);
    applyTheme(next);
  });
  $('#refresh').addEventListener('click', load);
  $('#filters').addEventListener('click', (e) => {
    const b = e.target.closest('[data-filter]');
    if (!b) return;
    state.filter = b.dataset.filter;
    store.set('filter', state.filter);
    render();
  });
  for (const b of document.querySelectorAll('[data-view]')) {
    b.addEventListener('click', () => { state.view = b.dataset.view; store.set('view', state.view); render(); });
  }
  $('#compact').addEventListener('click', () => {
    state.compact = !state.compact;
    store.set('compact', state.compact);
    renderControls();
  });
  let searchTimer;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.query = e.target.value; render(); }, 120);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== $('#search')) { e.preventDefault(); $('#search').focus(); }
    if (e.key === 'Escape' && document.activeElement === $('#search')) { $('#search').value = ''; state.query = ''; render(); $('#search').blur(); }
  });

  // Remember when the user last looked, for the "new" markers next time.
  const markSeen = () => store.set('lastSeen', new Date().toISOString());
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { markSeen(); return; }
    if (Date.now() - state.lastLoad > AUTO_REFRESH_MS) load();
  });
  window.addEventListener('pagehide', markSeen);

  // Refresh only while the tab is visible; keep relative times current.
  setInterval(() => { if (!document.hidden) load(); }, AUTO_REFRESH_MS);
  setInterval(() => { if (!document.hidden && !state.loading) render(); }, 60 * 1000);

  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(fitCards, 150); });
  document.fonts?.ready.then(fitCards);

  load();
}

document.addEventListener('DOMContentLoaded', init);
