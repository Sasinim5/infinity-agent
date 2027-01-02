/* ============================================================
   Infinity Agent Web — app.js (Pass 1)
   WS (/ws) + REST (/api) client per docs/web/PROTOCOL.md.
   Zero dependencies; i18n via i18n.js (t/applyI18n/setLang).
   ============================================================ */
'use strict';

/* ---------------- utilities ---------------- */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** minimal markdown-ish renderer: escape first, then code blocks, tables,
    headers, bold, inline code — placeholders protect code from transforms */
const md = (s) => {
  let text = esc(s);
  const blocks = [];
  // Placeholder delimiter built programmatically — no literal escape bytes in
  // source (a previous byte-level cleanup mangled them and corrupted every
  // bare digit in rendered messages).
  const PH = String.fromCharCode(1);
  const stash = (html) => {
    blocks.push(html);
    return `${PH}${blocks.length - 1}${PH}`;
  };
  // fenced code blocks
  text = text.replace(/```\w*\n?([\s\S]*?)```/g, (m, code) => stash(`<pre class="md-code">${code.replace(/\n$/, '')}</pre>`));
  // inline code
  text = text.replace(/`([^`\n]+)`/g, (m, code) => stash(`<code>${code}</code>`));
  // pipe tables: header row + |---| separator + body rows
  text = text.replace(/((?:^\|[^\n]*\|[ \t]*\n?)+)/gm, (block) => {
    const rows = block.trim().split('\n').filter((r) => r.trim());
    if (rows.length < 2 || !/^\|[\s:|-]+\|?$/.test(rows[1].trim())) return block;
    const cells = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    const head = cells(rows[0]);
    const body = rows.slice(2).map(cells);
    return `<table class="md-table"><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  });
  // headers
  text = text.replace(/^(#{1,4})[ \t]+(.+)$/gm, (m, h, t) => `<div class="mdh mdh${h.length}">${t}</div>`);
  // bold
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  // markdown links
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  // restore protected blocks (PH-delimited placeholders, can't collide with text)
  text = text.replace(new RegExp(`${PH}(\\d+)${PH}`, 'g'), (m, i) => blocks[+i] ?? m);
  return text;
};
const parseTs = (ts) => {
  const s = String(ts || '');
  if (!s) return null;
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T'));
  return isNaN(d) ? null : d;
};
const pad2 = (n) => String(n).padStart(2, '0');
/* created_at is UTC ISO — always render in local time, never substring the raw string */
const timeOf = (ts) => {
  const d = parseTs(ts);
  if (!d) { const m = String(ts || '').match(/(\d{2}:\d{2}:\d{2})/); return m ? m[1] : String(ts || ''); }
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};
const dayOf = (ts) => {
  const d = parseTs(ts);
  if (!d) return String(ts || '').slice(0, 10);
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

let toastTimer;
function toast(html, level) {
  const el = $('toast');
  el.innerHTML = `<span class="ok" style="${level === 'error' ? 'color:var(--red)' : level === 'warn' ? 'color:var(--amber)' : ''}">●</span><span>${html}</span>`;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
}
let toastActionTimer = null;
function toastAction(html, actionLabel, onAction) {
  const el = $('toast');
  el.innerHTML = `<span class="ok" style="color:var(--amber)">●</span><span>${html}</span><button class="mini-btn primary" style="margin-left:8px" id="toastActionBtn">${esc(actionLabel)}</button>`;
  el.classList.add('show');
  clearTimeout(toastTimer);
  clearTimeout(toastActionTimer);
  $('toastActionBtn').onclick = () => { el.classList.remove('show'); onAction(); };
  toastActionTimer = setTimeout(() => el.classList.remove('show'), 8000);
}

/* Auth token: launch link ?token= → kept in memory only, never in localStorage
   (browser storage would outlive the session and is readable by any script).
   The token is stripped from the address bar immediately. After a plain reload
   the token gate asks for it again — recover it from data/server-token. */
let authToken = (() => {
  try {
    const u = new URL(location.href);
    const fromUrl = u.searchParams.get('token');
    if (fromUrl) {
      u.searchParams.delete('token');
      history.replaceState(null, '', u.pathname + (u.searchParams.toString() ? '?' + u.searchParams.toString() : ''));
      return fromUrl;
    }
  } catch { }
  // Opt-in (Settings → General → remember token): localStorage is only read as
  // a fallback when the URL carries no token. The setting itself is enforced
  // after the first authenticated hello — off wipes any stored copy.
  try { return localStorage.getItem('ia.token') || ''; } catch { return ''; }
})();
function showTokenGate(invalid) {
  bootDismiss();
  const g = $('tokenGate');
  if (!g) return;
  g.style.display = 'flex';
  $('tokenError').style.display = invalid ? '' : 'none';
  setTimeout(() => $('tokenInput')?.focus(), 50);
}

async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET' };
  init.headers = { authorization: `Bearer ${authToken}` };
  if (opts.body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, init);
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401) {
    showTokenGate(!!authToken);
    throw new Error('unauthorized');
  }
  if (!res.ok) {
    const msg = (data && data.error) || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}
const apiQ = (path, params) => {
  const q = new URLSearchParams();
  for (const k in params) if (params[k] !== undefined && params[k] !== null && params[k] !== '') q.set(k, params[k]);
  const s = q.toString();
  return api(s ? `${path}?${s}` : path);
};

/* ---------------- state ---------------- */
const state = {
  sessions: [],
  queueCount: {},
  showSysTopics: (() => { try { return localStorage.getItem('ia.showSysTopics') === '1'; } catch { return false; } })(),
  currentSessionId: null,
  topics: {},        // sessionId -> [{id,title,messageCount,updatedAt,isTaskTopic}]
  viewTopic: {},     // sessionId -> topicId | null
  msgCache: {},      // topicId -> {messages, hasMore}
  turnTimingByMessageId: {}, // messageId -> turn timing (live events only)
  busy: {},          // sessionId -> turnId
  turns: {},         // turnId -> live turn state
  approvals: new Map(), // approvalId -> {sessionId,turnId,tool,args,display}
  routerMode: 'off',
  overrideTopicId: null,
  previewReq: 0,
  lastPreview: null,
  lastRouteDecision: {}, // sessionId -> {routeDecisionId, topicId}
  liveFinal: {},     // sessionId -> {topicId, root} — completed live turn owning the stream
  topicLoadToken: {}, // topicId -> latest history-load token
  topicLoading: {},   // topicId -> token currently loading
  topicLoadStartedAt: {}, // topicId -> epoch ms for current non-before load
  taskLive: {},       // topicId -> {taskId, runId, attemptId, seq, phase, segments, ...dom}
  taskLiveBuffered: {}, // topicId -> queued task live events during history load
  tasks: {},         // sessionId -> []
  modelsData: null,
  mcpServers: [],
  mcpConfig: [],
  quotas: [],
  subModels: [],
  subModelsResolved: [],
  keysData: null,
  configModels: null,
  dataDir: null,     // GET /api/config/data-dir → {dataDir, configuredDataDir, pending}
  helloDone: false,
  pendingItemsByTopic: {},
  pendingOpenCountByTopic: {},
  supervisorByTopic: {},
  patrolSummary: null,
  patrolCollapsedByTopic: (() => { try { return JSON.parse(localStorage.getItem('ia.patrolCollapsedByTopic') || '{}'); } catch { return {}; } })(),
};
let uiStateSaveTimer = null;
function queueUiStateSave(payload = {}) {
  if (!state.currentSessionId) return;
  const body = {
    currentSessionId: state.currentSessionId,
    ...(payload.viewTopic ? { viewTopic: payload.viewTopic } : {}),
  };
  if (uiStateSaveTimer) clearTimeout(uiStateSaveTimer);
  uiStateSaveTimer = setTimeout(() => {
    uiStateSaveTimer = null;
    api('/api/ui-state', { method: 'PUT', body }).catch(() => {});
  }, 250);
}

const runningShellCards = new Map(); // callId -> {elapsedEl, actionEl, startedAt}
const taskPhaseBadges = new Map(); // topicId -> {elapsedEl, phase}
let runningShellTicker = null;

function updateRunningShellElapsed() {
  const now = Date.now();
  for (const [callId, info] of runningShellCards.entries()) {
    if (!info.elapsedEl || !info.elapsedEl.isConnected) {
      runningShellCards.delete(callId);
      continue;
    }
    const secs = Math.max(0, Math.floor((now - info.startedAt) / 1000));
    info.elapsedEl.textContent = t('tool.elapsed', { n: secs });
  }
  for (const [topicId, info] of taskPhaseBadges.entries()) {
    if (!info.elapsedEl || !info.elapsedEl.isConnected) {
      taskPhaseBadges.delete(topicId);
      continue;
    }
    const secs = Math.max(0, Math.floor((now - info.startedAt) / 1000));
    info.elapsedEl.textContent = info.phase === 'verifying'
      ? t('task.liveVerifyingElapsed', { n: secs })
      : t('task.liveThinkingElapsed', { n: secs });
  }
  if (runningShellCards.size === 0 && taskPhaseBadges.size === 0 && runningShellTicker) {
    clearInterval(runningShellTicker);
    runningShellTicker = null;
  }
}

function bindRunningShellCard(callId, actionEl, elapsedEl, startedAt) {
  runningShellCards.set(callId, {
    actionEl,
    elapsedEl,
    startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
  });
  updateRunningShellElapsed();
  if (!runningShellTicker) {
    runningShellTicker = setInterval(updateRunningShellElapsed, 1000);
  }
}

function unbindRunningShellCard(callId) {
  const info = runningShellCards.get(callId);
  if (!info) return;
  runningShellCards.delete(callId);
  if (info.actionEl && info.actionEl.isConnected) {
    info.actionEl.style.display = 'none';
  }
  if (runningShellCards.size === 0 && taskPhaseBadges.size === 0 && runningShellTicker) {
    clearInterval(runningShellTicker);
    runningShellTicker = null;
  }
}

function bindTaskPhaseBadge(topicId, elapsedEl, phase, startedAt) {
  if (!elapsedEl) return;
  taskPhaseBadges.set(topicId, {
    elapsedEl,
    phase: phase === 'verifying' ? 'verifying' : 'thinking',
    startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
  });
  updateRunningShellElapsed();
  if (!runningShellTicker) runningShellTicker = setInterval(updateRunningShellElapsed, 1000);
}

function unbindTaskPhaseBadge(topicId) {
  taskPhaseBadges.delete(topicId);
  if (runningShellCards.size === 0 && taskPhaseBadges.size === 0 && runningShellTicker) {
    clearInterval(runningShellTicker);
    runningShellTicker = null;
  }
}

function requestKillShell(callId, actionEl) {
  if (!callId) return;
  if (actionEl) {
    actionEl.classList.add('pending');
    actionEl.textContent = t('tool.killing');
  }
  wsSend({ type: 'shell.kill', callId });
}
window.requestKillShell = requestKillShell;

const boot = {
  done: false,
  timeoutId: null,
};

const desktopBrowser = {
  enabled: !!(window.iaDesktop && window.iaDesktop.isDesktop && window.iaDesktop.browser),
  open: false,
  width: (() => {
    try {
      const saved = Number(localStorage.getItem('ia.browserPaneWidth') || 0);
      return Number.isFinite(saved) && saved >= 320 ? saved : 0;
    } catch {
      return 0;
    }
  })(),
  dragging: false,
  state: { visible: false, activeTabId: null, tabs: [] },
  offState: null,
  pendingOpen: false,
};

function desktopBrowserNormalizeUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value)) return value;
  return `https://${value}`;
}

function desktopBrowserShow(show) {
  if (!desktopBrowser.enabled) return;
  if (show && !boot.done) {
    desktopBrowser.pendingOpen = true;
    return;
  }
  desktopBrowser.pendingOpen = false;
  desktopBrowser.open = !!show;
  const pane = $('browserPane');
  const main = document.querySelector('.main');
  if (pane) pane.classList.toggle('open', desktopBrowser.open);
  if (main) main.classList.toggle('with-browser', desktopBrowser.open);
  if (!desktopBrowser.open) {
    window.iaDesktop.browser.setBounds(null).catch(() => {});
  } else {
    desktopBrowserSyncBounds();
  }
}

function desktopBrowserSyncBounds() {
  if (!desktopBrowser.enabled || !desktopBrowser.open || !boot.done) return;
  const el = $('browserViewport');
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (r.width < 10 || r.height < 10) return;
  window.iaDesktop.browser.setBounds({
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.round(r.width),
    height: Math.round(r.height),
  }).catch(() => {});
}

function desktopBrowserRenderTabs() {
  const tabsEl = $('browserTabs');
  if (!tabsEl) return;
  const tabs = desktopBrowser.state.tabs || [];
  const active = desktopBrowser.state.activeTabId;
  tabsEl.innerHTML = tabs.map((tab) => `
    <button class="browser-tab ${tab.id === active ? 'on' : ''}" data-tab-id="${esc(tab.id)}">
      <span class="title">${esc(tab.title || tab.url || 'New Tab')}</span>
      <span class="close" data-close-tab="${esc(tab.id)}">✕</span>
    </button>
  `).join('') + `<button class="browser-tab new" id="browserNewTabBtn">＋</button>`;
  const current = tabs.find((t) => t.id === active);
  const addr = $('browserAddressInput');
  if (addr && current) addr.value = current.url || '';
}

function desktopBrowserApplyState(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.__show__) {
    if (!desktopBrowser.open) desktopBrowserShow(true);
    return;
  }
  desktopBrowser.state = payload;
  if (payload.visible && !desktopBrowser.open) desktopBrowserShow(true);
  desktopBrowserRenderTabs();
}

function desktopBrowserInitUi() {
  if (!desktopBrowser.enabled) return;
  $('browserToggleBtn').style.display = '';
  $('browserToggleBtn').addEventListener('click', () => desktopBrowserShow(!desktopBrowser.open));
  $('browserBackBtn').addEventListener('click', () => window.iaDesktop.browser.back().catch(() => {}));
  $('browserForwardBtn').addEventListener('click', () => window.iaDesktop.browser.forward().catch(() => {}));
  $('browserReloadBtn').addEventListener('click', () => window.iaDesktop.browser.reload().catch(() => {}));
  $('browserAddressInput').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const url = desktopBrowserNormalizeUrl(e.currentTarget.value);
    if (!url) return;
    window.iaDesktop.browser.navigate(url).catch((err) => toast(t('app.restFailed', { msg: esc(err.message) }), 'error'));
  });
  $('browserTabs').addEventListener('click', (e) => {
    const closeId = e.target?.dataset?.closeTab;
    if (closeId) {
      e.stopPropagation();
      window.iaDesktop.browser.closeTab(closeId).catch(() => {});
      return;
    }
    if (e.target?.id === 'browserNewTabBtn') {
      window.iaDesktop.browser.newTab().catch(() => {});
      return;
    }
    const tabBtn = e.target.closest('[data-tab-id]');
    if (!tabBtn) return;
    window.iaDesktop.browser.selectTab(tabBtn.dataset.tabId).catch(() => {});
  });

  const splitHandle = $('browserSplitHandle');
  splitHandle.addEventListener('mousedown', (e) => {
    if (!desktopBrowser.open) return;
    desktopBrowser.dragging = true;
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!desktopBrowser.dragging) return;
    const main = document.querySelector('.main');
    const pane = $('browserPane');
    if (!main || !pane) return;
    const rect = main.getBoundingClientRect();
    const min = 320;
    const max = Math.max(min, rect.width - 320);
    const width = Math.max(min, Math.min(max, rect.right - e.clientX));
    pane.style.width = `${Math.round(width)}px`;
    desktopBrowser.width = Math.round(width);
    desktopBrowserSyncBounds();
  });
  window.addEventListener('mouseup', () => {
    if (!desktopBrowser.dragging) return;
    desktopBrowser.dragging = false;
    if (desktopBrowser.width >= 320) {
      try { localStorage.setItem('ia.browserPaneWidth', String(desktopBrowser.width)); } catch {}
    }
  });
  const ro = new ResizeObserver(() => desktopBrowserSyncBounds());
  ro.observe($('browserViewport'));
  window.addEventListener('resize', desktopBrowserSyncBounds);
  desktopBrowser.offState = window.iaDesktop.browser.onState(desktopBrowserApplyState);

  if (desktopBrowser.width >= 320) $('browserPane').style.width = `${desktopBrowser.width}px`;
}

function desktopBrowserLinkIntercept(root) {
  if (!desktopBrowser.enabled || !root) return;
  root.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (!/^https?:\/\//i.test(href)) return;
    e.preventDefault();
    desktopBrowserShow(true);
    window.iaDesktop.browser.open(href).catch((err) => toast(t('app.restFailed', { msg: esc(err.message) }), 'error'));
  });
}

function bootDismiss() {
  if (boot.done) return;
  if (boot.timeoutId) {
    clearTimeout(boot.timeoutId);
    boot.timeoutId = null;
  }
  boot.done = true;
  const overlay = $('bootOverlay');
  if (overlay) overlay.remove();
}

function bootSetStatus(text, percent) {
  if (boot.done) return;
  const overlay = $('bootOverlay');
  if (!overlay) return;
  const statusEl = $('bootStatus');
  const percentEl = $('bootPercent');
  const fillEl = $('bootFill');
  if (statusEl && text) statusEl.textContent = text;
  if (typeof percent === 'number' && Number.isFinite(percent)) {
    const v = Math.max(0, Math.min(100, percent));
    if (percentEl) percentEl.textContent = `${Math.round(v)}%`;
    if (fillEl) fillEl.style.width = `${v}%`;
  }
}

function bootSetError(text) {
  if (boot.done) return;
  const overlay = $('bootOverlay');
  if (!overlay) return;
  overlay.classList.add('error');
  const statusEl = $('bootStatus');
  const errorEl = $('bootError');
  const hintEl = $('bootHint');
  if (statusEl) statusEl.textContent = t('boot.failed');
  if (errorEl) errorEl.textContent = text || t('boot.timeout');
  if (hintEl) hintEl.textContent = t('boot.timeout');
}

function bootFinish() {
  if (boot.done) return;
  if (boot.timeoutId) {
    clearTimeout(boot.timeoutId);
    boot.timeoutId = null;
  }
  bootSetStatus(t('boot.done'), 100);
  const overlay = $('bootOverlay');
  boot.done = true;
  if (!overlay) return;
  overlay.classList.add('done');
  setTimeout(() => overlay.remove(), 340);
  if (desktopBrowser.pendingOpen) desktopBrowserShow(true);
  desktopBrowserSyncBounds();
}

function bootInit() {
  bootSetStatus(t('boot.connectingService'), 60);
  if (boot.timeoutId) clearTimeout(boot.timeoutId);
  boot.timeoutId = setTimeout(() => {
    if (!boot.done) bootSetError(t('boot.timeout'));
  }, 20000);
}

const curTopics = () => state.topics[state.currentSessionId] || [];
const curTopicId = () => state.viewTopic[state.currentSessionId] || null;
const topicById = (id) => curTopics().find((x) => x.id === id) || null;
const topicHasRunningTask = (topicId) => (state.tasks[state.currentSessionId] || []).some((tk) => tk.topicId === topicId && (tk.status === 'running' || tk.status === 'queued'));
const topicTitle = (id) => {
  if (!id) return t('route.newTopic');
  const tp = topicById(id);
  return tp ? tp.title : id;
};

/* ============================================================
   WS layer — auto reconnect, exponential backoff 1s..30s
   ============================================================ */
let ws = null;
let wsBackoff = 1000;
let wsAlive = false;
let reconnectTimer = null;
let countdownTimer = null;
// Watchdog: any inbound frame refreshes lastFrameAt; if the socket goes
// silent for >75s (half-open connection), close it to trigger reconnect.
let lastFrameAt = Date.now();
setInterval(() => {
  if (ws && ws.readyState === 1 && Date.now() - lastFrameAt > 75000) {
    try { ws.close(); } catch { }
  }
}, 15000);

function wsUrl() {
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws?token=' + encodeURIComponent(authToken);
}
function wsSend(obj) {
  if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; }
  return false;
}
function showConn(kind, text) {
  const p = $('connPill');
  p.className = 'conn-pill ' + kind;
  $('connText').textContent = text;
}

function connect() {
  showConn('warn', t('app.connecting'));
  let sock;
  try { sock = new WebSocket(wsUrl()); } catch { scheduleReconnect(); return; }
  ws = sock;
  // Guard every handler by socket identity so a stale socket's events never
  // schedule reconnects or dispatch into the current session.
  sock.onopen = () => {
    if (ws !== sock) return;
    wsAlive = true;
    wsBackoff = 1000;
    lastFrameAt = Date.now();
    showConn('ok', t('app.connected'));
    if (!state.helloDone) bootSetStatus(t('boot.connectingService'), 72);
  };
  sock.onmessage = (ev) => { if (ws !== sock) return; lastFrameAt = Date.now(); let msg; try { msg = JSON.parse(ev.data); } catch { return; } dispatch(msg); };
  sock.onclose = () => { if (ws !== sock) return; wsAlive = false; scheduleReconnect(); };
  sock.onerror = () => { try { sock.close(); } catch { } };
}
/* Immediate freshness check for moments the throttled watchdog can't cover
   (tab regains focus after sleep/backgrounding). Server pings every 30s, so
   >40s of silence means the connection is dead - reconnect now. */
function ensureFreshConnection() {
  const stale = !ws || ws.readyState !== 1 || Date.now() - lastFrameAt > 40000;
  if (!stale) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer); reconnectTimer = null;
    clearInterval(countdownTimer); countdownTimer = null;
  }
  const old = ws; ws = null;
  try { old && old.close(); } catch { }
  connect();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) ensureFreshConnection(); });
window.addEventListener('focus', ensureFreshConnection);
window.addEventListener('online', ensureFreshConnection);
function scheduleReconnect() {
  if (reconnectTimer) return;
  const wait = wsBackoff;
  wsBackoff = Math.min(wsBackoff * 2, 30000);
  let left = Math.round(wait / 1000);
  showConn('warn', t('app.reconnecting', { s: left }));
  countdownTimer = setInterval(() => {
    left -= 1;
    if (left > 0) showConn('warn', t('app.reconnecting', { s: left }));
  }, 1000);
  reconnectTimer = setTimeout(() => {
    clearTimeout(reconnectTimer); reconnectTimer = null;
    clearInterval(countdownTimer); countdownTimer = null;
    connect();
  }, wait);
}

/* ---------------- dispatch ---------------- */
function dispatch(msg) {
  switch (msg.type) {
    case 'ping': return; // keepalive; lastFrameAt already refreshed at entry
    case 'hello': return onHello(msg);
    case 'error': return onWsError(msg);
    case 'turn.start': return onTurnStart(msg);
    case 'turn.rejected':
      // Busy no longer rejects (messages queue server-side); kept for protocol compat.
      toast(t('turn.rejectedBusy'), 'warn');
      return;
    case 'turn.queued':
      state.queueCount[msg.sessionId] = msg.position;
      if (msg.sessionId === state.currentSessionId) {
        toast(t('turn.queuedToast', { n: msg.position }));
        updateComposerState();
      }
      return;
    case 'turn.steer': return onTurnSteer(msg);
    case 'turn.queue':
      state.queueCount[msg.sessionId] = msg.count;
      if (msg.sessionId === state.currentSessionId) updateComposerState();
      return;
    case 'route.decided': return onRouteDecided(msg);
    case 'memory.injected': return onMemoryInjected(msg);
    case 'stream.delta': return onStreamDelta(msg);
    case 'stream.reasoning': return onStreamReasoning(msg);
    case 'tool.start': return onToolStart(msg);
    case 'tool.end': return onToolEnd(msg);
    case 'approval.request': return onApprovalRequest(msg);
    case 'approval.resolved': return onApprovalResolved(msg);
    case 'turn.end': return onTurnEnd(msg);
    case 'turn.error': return onTurnError(msg);
    case 'route.preview.result': return onRoutePreviewResult(msg);
    case 'topics.changed': return onTopicsChanged(msg.sessionId);
    case 'sessions.changed':
      void refreshSessions();
      void loadPatrolSummary();
      return;
    case 'memory.changed':
      // Always reload (cheap local call) so the tab badge stays fresh even
      // when the pane is not open.
      if (msg.sessionId === state.currentSessionId) loadMemory();
      return;
    case 'config.changed': return onConfigChanged(msg.keys || []);
    case 'mcp.changed':
      loadMcpStatus();
      loadMcpConfig();
      return;
    case 'task.event': return onTaskEvent(msg);
    case 'kb.changed':
      if (msg.sessionId === state.currentSessionId) { loadKb(); }
      return;
    case 'task.tool.start': return onTaskToolStart(msg);
    case 'task.tool.end': return onTaskToolEnd(msg);
    case 'task.phase': return onTaskPhase(msg);
    case 'shell.kill.result': return onShellKillResult(msg);
    case 'todos.changed': {
      if (msg.topicId && msg.topicId === curTopicId()) {
        void loadTodos();
        void loadSupervisor();
      }
      void loadPatrolSummary();
      return;
    }
    case 'pending.changed': {
      if (msg.topicId) {
        state.pendingOpenCountByTopic[msg.topicId] = msg.openCount || 0;
        if (msg.topicId === curTopicId()) {
          void loadPendingItems();
        }
      }
      return;
    }
    case 'supervisor.changed': {
      if (msg.sessionId && msg.topicId && Array.isArray(state.topics[msg.sessionId])) {
        state.topics[msg.sessionId] = state.topics[msg.sessionId].map((tp) => tp.id === msg.topicId
          ? {
            ...tp,
            ...(msg.status !== undefined ? { chainStatus: msg.status } : {}),
            ...(typeof msg.latestObservation === 'string' ? { supervisorNote: msg.latestObservation } : {}),
          }
          : tp);
      }
      renderWsSwitcher();
      if (msg.sessionId === state.currentSessionId) {
        renderTopics();
      }
      void loadPatrolSummary();
      if (msg.topicId && msg.topicId === curTopicId()) {
        void loadSupervisor();
      }
      return;
    }
    case 'autocontinue.pending': {
      if (msg.sessionId !== state.currentSessionId || msg.topicId !== curTopicId()) return;
      const label = msg.phase === 'working_state'
        ? t('autocontinue.workingState')
        : t('autocontinue.pending', { done: msg.done, total: msg.total });
      toastAction(
        label,
        t('autocontinue.cancel'),
        () => wsSend({ type: 'autocontinue.cancel', sessionId: state.currentSessionId, topicId: msg.topicId }),
      );
      return;
    }
    case 'autocontinue.cancelled':
      if (msg.sessionId === state.currentSessionId && msg.topicId === curTopicId()) {
        toast(t('autocontinue.cancelled'));
      }
      return;
    case 'task.stream.delta': return onTaskStreamDelta(msg);
    case 'toast': return toast(esc(msg.text), msg.level);
  }
}

/* ---------------- hello / full refresh ---------------- */
async function onHello(msg) {
  const firstHello = !state.helloDone;
  if (firstHello) bootSetStatus(t('boot.loadingSessions'), 88);
  try {
    state.helloDone = true;
    state.sessions = msg.sessions || [];
    state.routerMode = (msg.config && msg.config.routerMode) || 'off';
    state.busy = {};
    for (const at of msg.activeTurns || []) state.busy[at.sessionId] = at.turnId;
    // Refreshing mid-turn used to leave the UI blind: state.turns was empty, so
    // every stream.delta/tool card of the still-running turn was silently dropped
    // (only a static busy placeholder showed). Rebuild REAL live turn states from
    // the server's active-turn snapshot so live updates resume immediately.
    for (const at of msg.activeTurns || []) {
      if (!state.turns[at.turnId]) {
        state.turns[at.turnId] = newTurnState(at.sessionId, at.turnId, at.topicId ?? null, null, null, at.origin || 'user');
      }
    }
    mountLiveTurn();
    // Reconcile local turn state with the server's active-turn snapshot: turns
    // that ended while we were disconnected (server restart, WS drop) never got
    // turn.end — without this they stay !done forever and the composer shows
    // "waiting for current turn" permanently.
    const activeTurnIds = new Set((msg.activeTurns || []).map((at) => at.turnId));
    for (const [turnId, ts] of Object.entries(state.turns)) {
      if (!activeTurnIds.has(turnId)) {
        ts.done = true;
        if (ts.root && ts.root.isConnected) ts.root.remove();
        delete state.turns[turnId];
      }
    }
    state.approvals.clear();
    for (const ap of msg.pendingApprovals || []) state.approvals.set(ap.approvalId, ap);

    // pick session: keep current if still valid, else server-persisted UI state,
    // else localStorage, else lastActiveSessionId, else first.
    const ids = state.sessions.map((s) => s.id);
    const persistedSessionId = (msg.uiState && typeof msg.uiState.currentSessionId === 'string')
      ? msg.uiState.currentSessionId
      : null;
    if (!ids.includes(state.currentSessionId)) {
      let saved = null;
      try { saved = localStorage.getItem('ia.session'); } catch { }
      state.currentSessionId = (persistedSessionId && ids.includes(persistedSessionId)) ? persistedSessionId
        : (saved && ids.includes(saved)) ? saved
        : ids.includes(msg.lastActiveSessionId) ? msg.lastActiveSessionId
        : ids[0] || null;
    }
    if (msg.uiState && msg.uiState.viewTopicBySession && typeof msg.uiState.viewTopicBySession === 'object') {
      for (const [sid, tid] of Object.entries(msg.uiState.viewTopicBySession)) {
        if (typeof tid === 'string' && tid && !state.viewTopic[sid]) {
          state.viewTopic[sid] = tid;
        }
      }
    }
    try {
      const savedTopics = JSON.parse(localStorage.getItem('ia.viewTopic') || '{}');
      for (const [sid, tid] of Object.entries(savedTopics)) {
        if (!state.viewTopic[sid]) state.viewTopic[sid] = tid;
      }
    } catch { }
    // Persist the resolved session immediately (not only on explicit switches) so
    // the next visit restores whatever was active when the page was last closed.
    try { if (state.currentSessionId) localStorage.setItem('ia.session', state.currentSessionId); } catch { }
    renderRouterSeg();
    renderWsSwitcher();
    renderApprovalDock();
    await refreshSessions();           // also loads topics for current session
    await loadPatrolSummary();
    await Promise.all([loadModelsData(), loadKeys(), loadConfigModels(), loadCatalog(), loadConfig(), loadTasks(), loadMemory(), loadKb(), loadMcpStatus(), loadSubModels(), loadMcpConfig(), loadQuotas()]);
    // Live turn shells are created EARLY in onHello (before model data loads) —
    // currentModelLabel() then fell back to a bare "assistant". Now that model
    // data is in, fix every live turn's header label.
    for (const ts of Object.values(state.turns)) {
      const who = ts.assistantEl?.querySelector('.who');
      if (who) who.textContent = currentModelLabel();
    }
    if (state.currentSessionId) {
      const want = state.viewTopic[state.currentSessionId];
      const valid = want && curTopics().some((tp) => tp.id === want) ? want : mostRecentTopicId();
      await selectTopic(valid, { forceHistory: true });
    }
    else renderStreamEmpty(t('empty.noSessions'));
    updateComposerState();
    // Token persistence policy (opt-in): remember in this browser ↔ memory-only.
    try {
      if (state.rememberToken) {
        if (authToken) localStorage.setItem('ia.token', authToken);
      } else {
        localStorage.removeItem('ia.token');
      }
    } catch { }
    refreshTopbarChips(null);
    mountBusyPlaceholders();
  } finally {
    if (firstHello) bootFinish();
  }
}

function mostRecentTopicId() {
  const tps = curTopics();
  return tps.length ? tps[0].id : null; // server returns most-recent first
}

function chainStatusRank(status) {
  if (status === 'error') return 4;
  if (status === 'attention') return 3;
  if (status === 'running') return 2;
  if (status === 'advancing') return 1;
  if (status === 'parked') return 0;
  return 0;
}

function topicRuntimeStatus(sessionId, topicId, fallback) {
  const running = Object.values(state.turns).some((ts) => ts.sessionId === sessionId && !ts.done && ts.topicId === topicId);
  if (running) return 'running';
  return fallback || null;
}

function workspaceAggregateStatus(sessionId) {
  const topics = state.topics[sessionId] || [];
  let max = null;
  let attentionCount = 0;
  const activeTopics = [];
  for (const tp of topics) {
    const status = topicRuntimeStatus(sessionId, tp.id, tp.chainStatus || null);
    if (!status) continue;
    if (status === 'attention') attentionCount += 1;
    if (!max || chainStatusRank(status) > chainStatusRank(max)) max = status;
    activeTopics.push(tp);
  }
  if (!max) {
    const sess = state.sessions.find((s) => s.id === sessionId);
    const fallback = sess?.chainStatus || null;
    return {
      status: fallback,
      attentionCount: Number(sess?.chainAttentionCount || 0),
      activeTopics: [],
    };
  }
  return { status: max, attentionCount, activeTopics };
}

function chainStatusBadge(status) {
  if (status === 'running') return `● ${t('patrol.status.running')}`;
  if (status === 'advancing') return `◐ ${t('patrol.status.advancing')}`;
  if (status === 'parked') return `⏸ ${t('patrol.status.parked')}`;
  if (status === 'attention') return `⚠ ${t('patrol.status.attention')}`;
  if (status === 'error') return `✕ ${t('patrol.status.error')}`;
  return '';
}

function onWsError(msg) {
  toast(esc(msg.message), 'error');
  if (msg.inReplyTo === 'approval.resolve' && msg.refId) {
    state.approvals.delete(msg.refId);
    renderApprovalDock();
  }
  if (msg.inReplyTo === 'message.send') updateComposerState();
}

/* ---------------- sessions (workspaces) ---------------- */
async function refreshSessions() {
  try { state.sessions = await api('/api/sessions'); } catch (e) { toast(esc(e.message), 'error'); return; }
  if (state.currentSessionId && !state.sessions.find((s) => s.id === state.currentSessionId)) {
    state.currentSessionId = state.sessions[0]?.id || null;
  }
  renderWsSwitcher();
  if (state.currentSessionId) await loadTopics(state.currentSessionId);
  else { renderTopics(); renderStreamEmpty(t('empty.noSessions')); }
  renderSupervisorChip();
}

function renderWsSwitcher() {
  const w = state.sessions.find((s) => s.id === state.currentSessionId);
  $('wsName').textContent = w ? w.name : '—';
  $('wsPath').textContent = w ? w.cwd : '';
  $('brandSess').textContent = w ? `${t('topbar.sessionLabel')}: ${w.name}` : '';
  const idx = state.sessions.findIndex((s) => s.id === state.currentSessionId);
  $('wsFootSess').textContent = w ? t('sidebar.sessionOf', { n: idx + 1, N: state.sessions.length }) : '—';
  $('dbInfo').textContent = w ? w.cwd : 'data\\agent.db';
  $('wsList').innerHTML = state.sessions.map((s) => `
    <div class="ws-row ${s.id === state.currentSessionId ? 'on' : ''}" onclick="switchWorkspace('${s.id}')">
      <div class="ws-row-main">
        <span class="ws-row-name">${esc(s.name)}</span>
        <span class="ws-row-path">${esc(s.cwd)}</span>
      </div>
      ${(() => {
        const agg = workspaceAggregateStatus(s.id);
        const st = agg.status;
        if (!st) return '';
        return `<span class="busy-dot st-${st}" title="${esc(chainStatusBadge(st))}"></span>`;
      })()}
      <span class="ws-row-count mono">${t('ws.topicsCount', { n: s.topicCount })}</span>
      <span class="ws-check">${s.id === state.currentSessionId ? '✓' : ''}</span>
    </div>`).join('') || `<div class="empty" style="padding:14px">${t('empty.noSessions')}</div>`;
}

function switchWorkspace(id) {
  if (id === state.currentSessionId) { closeWsPop(); return; }
  state.currentSessionId = id;
  try { localStorage.setItem('ia.session', id); } catch { }
  queueUiStateSave();
  state.overrideTopicId = null;
  renderOverrideChip();
  closeWsPop();
  renderWsSwitcher();
  loadTopics(id).then(() => selectTopic(state.viewTopic[id] || mostRecentTopicId(), { forceHistory: true }));
  void loadPatrolSummary();
  loadTasks();
  if (currentPane() === 'memory') loadMemory();
  if (currentPane() === 'kb') loadKb();
  if (currentPane() === 'rules') loadRules();
  renderApprovalDock();
  updateComposerState();
  toast(t('toast.wsSwitched', { name: esc(state.sessions.find((s) => s.id === id)?.name || id), path: esc(state.sessions.find((s) => s.id === id)?.cwd || '') }));
}

/* workspace popover */
function toggleWsPop(e) { if (e) e.stopPropagation(); renderWsSwitcher(); wsHideForms(); $('wsPop').classList.toggle('open'); }
function closeWsPop() { $('wsPop').classList.remove('open'); }
function workspaceTitleFromPath(cwd, sep = '\\') {
  const segs = String(cwd || '').split(sep).filter(Boolean);
  return segs.length ? segs[segs.length - 1].replace(/[\\/]+$/, '') : String(cwd || '').trim();
}
function wsShowForm(which) {
  if (which === 'new') {
    wsOpenNewWorkspacePicker();
    return;
  }
  const wsNew = $('wsNewForm');
  if (wsNew) wsNew.style.display = 'none';
  $('wsRenForm').style.display = which === 'rename' ? 'flex' : 'none';
  if (which === 'rename') {
    const w = state.sessions.find((s) => s.id === state.currentSessionId);
    $('wsRenName').value = w ? w.name : '';
    setTimeout(() => $('wsRenName').focus(), 30);
  }
}
function wsHideForms() {
  const wsNew = $('wsNewForm');
  if (wsNew) wsNew.style.display = 'none';
  $('wsRenForm').style.display = 'none';
}
async function wsCreateFromPath(cwd, title) {
  const wanted = String(cwd || '').trim();
  if (!wanted) { toast(t('toast.wsPathRequired'), 'warn'); return null; }
  const normalize = (v) => String(v || '').replace(/[\\/]+$/, '').toLowerCase();
  const existing = state.sessions.find((s) => normalize(s.cwd) === normalize(wanted));
  if (existing) {
    closeWsPop();
    switchWorkspace(existing.id);
    return existing;
  }
  try {
    const s = await api('/api/sessions', { method: 'POST', body: { cwd: wanted, ...(title ? { title } : {}) } });
    closeWsPop();
    await refreshSessions();
    switchWorkspace(s.id);
    return s;
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
  return null;
}
function wsOpenNewWorkspacePicker() {
  closeWsPop();
  openDirPicker();
}

/* ---------------- directory picker (shared: New workspace, Settings → Data directory) ---------------- */
const dp = { path: '', parent: null, sep: '\\', dirs: [], selIndex: -1, loading: false, onPick: null };

async function openDirPicker(opts = {}) {
  // Default mode (workspace): picking a folder immediately creates/switches to
  // that workspace. With opts.onPick the picker only reports the chosen path
  // back — no workspace create (used by Settings → Data directory Browse…).
  dp.onPick = typeof opts.onPick === 'function' ? opts.onPick : null;
  $('dirOverlay').classList.add('open');
  const fallback = state.sessions.find((s) => s.id === state.currentSessionId)?.cwd || '';
  const start = (opts.start !== undefined ? opts.start : fallback).trim();
  if (start) {
    const ok = await loadDir(start, { silent: true });
    if (ok) return;
    // fall back to drive list when the typed path is not listable
  }
  loadDir(null);
}
function closeDirPicker() { dp.onPick = null; $('dirOverlay').classList.remove('open'); }

async function loadDir(path, opts = {}) {
  dp.loading = true;
  renderDirLoading();
  try {
    const data = path === null
      ? await api('/api/fs/list')
      : await apiQ('/api/fs/list', { path });
    dp.path = data.path ?? '';
    dp.parent = data.parent ?? null;
    dp.sep = data.sep || '\\';
    dp.dirs = data.dirs || [];
    dp.selIndex = dp.dirs.length ? 0 : -1;
    dp.loading = false;
    renderDir();
    return true;
  } catch (e) {
    dp.loading = false;
    if (!opts.silent) toast(t('app.restFailed', { msg: esc(e.message) }), 'error');
    renderDir(); // stay on the current layer
    return false;
  }
}

function renderDirLoading() {
  $('dpList').innerHTML = `<div class="empty"><span class="dp-spin">◌</span> ${t('app.loading')}</div>`;
}

function dpCrumbsHtml() {
  if (!dp.path) return `<span class="crumb-seg" style="color:var(--t-1);font-weight:600">${t('dp.thisPc')}</span>`;
  const segs = dp.path.split(dp.sep).filter(Boolean);
  let acc = '';
  const parts = [`<span class="crumb-seg" data-p="" style="color:var(--t-3)">${t('dp.thisPc')}</span>`];
  segs.forEach((seg, i) => {
    acc = i === 0 ? seg + dp.sep : acc + seg + (i < segs.length - 1 ? dp.sep : '');
    const isLast = i === segs.length - 1;
    parts.push(`<span class="crumb-sep">${dp.sep}</span>`);
    parts.push(`<span class="crumb-seg" data-p="${esc(acc)}" ${isLast ? 'style="color:var(--t-1);font-weight:600"' : ''}>${esc(seg)}</span>`);
  });
  return parts.join('');
}

function renderDir() {
  $('dpCrumbs').innerHTML = dpCrumbsHtml();
  // up button: parent "" → drive list; parent null → disabled (drive list layer or fs root)
  const up = $('dpUp');
  if (dp.path === '') up.disabled = true;
  else up.disabled = false;
  $('dpSelect').disabled = dp.path === '';
  $('dpSelect').style.opacity = dp.path === '' ? '.5' : '';
  $('dpHint').textContent = dp.path;
  $('dpList').innerHTML = dp.dirs.length
    ? dp.dirs.map((dir, i) => `<div class="dp-row${i === dp.selIndex ? ' sel' : ''}" data-i="${i}" onclick="dpEnter(${i})">
        <span class="dp-ico">📁</span><span class="dp-name">${esc(dir.name)}</span>
      </div>`).join('')
    : `<div class="empty">${t('dp.empty')}</div>`;
  const sel = $('dpList').querySelector('.dp-row.sel');
  if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
}

function dpEnter(i) {
  const dir = dp.dirs[i];
  if (dir) loadDir(dir.path);
}
function dpUp() {
  if (dp.path === '') return;
  if (dp.parent === '') loadDir(null);       // drive root → drive list
  else if (dp.parent) loadDir(dp.parent);
}
function dpSelectCurrent() {
  if (!dp.path) return;
  const picked = dp.path;
  if (dp.onPick) {
    // callback mode (storage Browse…): just hand the path back, nothing else
    const cb = dp.onPick;
    dp.onPick = null;
    closeDirPicker();
    cb(picked);
    return;
  }
  closeDirPicker();
  // picking a folder is the create action (name auto-derived from folder name)
  wsCreateFromPath(picked, workspaceTitleFromPath(picked, dp.sep));
}

/* keyboard navigation inside the picker */
document.addEventListener('keydown', (e) => {
  if (!$('dirOverlay').classList.contains('open')) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!dp.dirs.length) return;
    dp.selIndex = e.key === 'ArrowDown'
      ? Math.min(dp.selIndex + 1, dp.dirs.length - 1)
      : Math.max(dp.selIndex - 1, 0);
    renderDir();
  }
  if (e.key === 'Enter') { e.preventDefault(); dpEnter(dp.selIndex); }
  if (e.key === 'Backspace') { e.preventDefault(); dpUp(); }
});
async function wsRename() {
  const name = $('wsRenName').value.trim();
  if (!name || !state.currentSessionId) return;
  try {
    await api(`/api/sessions/${state.currentSessionId}`, { method: 'PATCH', body: { name } });
    closeWsPop();
    await refreshSessions();
    toast(t('toast.wsRenamed', { name: esc(name) }));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}

/* ---------------- topics ---------------- */
async function loadTopics(sessionId) {
  try { state.topics[sessionId] = await api(`/api/sessions/${sessionId}/topics`); }
  catch (e) { state.topics[sessionId] = []; }
  if (sessionId === state.currentSessionId) renderTopics();
}
function renderTopics() {
  const filter = ($('topicFilter').value || '').toLowerCase();
  // The sidebar lists user-created topics only; task/system topics live in a
  // collapsed group at the bottom (and via the tasks panel).
  const visible = curTopics().filter((tp) => !tp.isTaskTopic);
  const hidden = curTopics().filter((tp) => tp.isTaskTopic);
  const tps = visible.filter((tp) => !filter || tp.title.toLowerCase().includes(filter));
  const renderRow = (tp) => {
    const active = tp.id === curTopicId();
    const status = topicRuntimeStatus(state.currentSessionId, tp.id, tp.chainStatus || null);
    const statusText = chainStatusBadge(status);
    return `<div class="topic${active ? ' active' : ''}" data-topic="${tp.id}" onclick="selectTopic('${tp.id}')">
      <div class="t-top"><span class="t-title">${esc(tp.title)}</span>${tp.isTaskTopic ? '<span class="t-badge task">task</span>' : ''}</div>
      <div class="t-meta"><span>${tp.messageCount} msgs</span><span>·</span><span>${esc(dayOf(tp.updatedAt))}</span>${statusText ? `<span class="t-run st-${status}">${esc(statusText)}</span>` : ''}</div>
      <div class="t-del" onclick="deleteTopic(event, '${tp.id}', '${status || ''}')" title="${t('topics.delete')}">🗑 ${t('topics.delete')}</div>
    </div>`;
  };
  let html = tps.map(renderRow).join('') || `<div class="empty" style="padding:16px">${t('sidebar.noTopics')}</div>`;
  if (hidden.length > 0) {
    const open = !!state.showSysTopics;
    const sysRows = open
      ? hidden.filter((tp) => !filter || tp.title.toLowerCase().includes(filter)).map(renderRow).join('')
      : '';
    html += `<div class="sys-topics-toggle" onclick="toggleSysTopics()">
      <span class="chev">${open ? '▾' : '▸'}</span> ${t('sidebar.sysTopics', { n: hidden.length })}
    </div><div id="sysTopicList"${open ? '' : ' style="display:none"'}>${sysRows}</div>`;
  }
  $('topicCount').textContent = t('sidebar.active', { n: visible.length });
  $('topicList').innerHTML = html;
  updateChatHead();
}
function toggleSysTopics() {
  state.showSysTopics = !state.showSysTopics;
  try { localStorage.setItem('ia.showSysTopics', state.showSysTopics ? '1' : ''); } catch { }
  renderTopics();
}
window.toggleSysTopics = toggleSysTopics;
async function deleteTopic(ev, topicId, status) {
  ev.stopPropagation();
  if (status === 'running') {
    toast(t('topics.stopFirst'), 'warn');
    return;
  }
  if (!confirm(t('topics.deleteConfirm'))) return;
  try {
    await api(`/api/topics/${topicId}`, { method: 'DELETE' });
    toast(t('topics.deleted'));
    delete state.msgCache[topicId];
    const wasCurrent = topicId === curTopicId();
    await loadTopics(state.currentSessionId);
    if (wasCurrent) {
      const next = mostRecentTopicId();
      if (next) selectTopic(next, { forceHistory: true });
      else { renderTopics(); updateChatHead(); }
    }
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
window.deleteTopic = deleteTopic;
async function createTopic() {
  if (!state.currentSessionId) { toast(t('toast.needSession'), 'warn'); return; }
  try {
    const tp = await api(`/api/sessions/${state.currentSessionId}/topics`, { method: 'POST', body: {} });
    await loadTopics(state.currentSessionId);
    selectTopic(tp.id, { forceHistory: true });
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function selectTopic(topicId, opts = {}) {
  if (!state.currentSessionId) return;
  closeSupervisorChipDropdown();
  /* a completed live turn owns this topic's render while its DOM is attached;
     only a real switch-back (detached) falls through to a fresh server pull */
  const lf = state.liveFinal && state.liveFinal[state.currentSessionId];
  if (topicId && lf && lf.topicId === topicId && !opts.forceHistory) {
    if (lf.root && lf.root.isConnected) {
      state.viewTopic[state.currentSessionId] = topicId;
      renderTopics();
      updateChatHead();
      loadTodos();
      return;
    }
    delete state.liveFinal[state.currentSessionId];
  }
  state.viewTopic[state.currentSessionId] = topicId || null;
  try { localStorage.setItem('ia.viewTopic', JSON.stringify(state.viewTopic)); } catch { }
  if (topicId) {
    queueUiStateSave({ viewTopic: { sessionId: state.currentSessionId, topicId } });
  } else {
    queueUiStateSave();
  }
  renderTopics();
  updateChatHead();
  if (!topicId) { renderStreamEmpty(curTopics().length ? t('empty.pickTopic') : t('sidebar.noTopics')); mountLiveTurn(); return; }
  const forceHistory = !!opts.forceHistory || !!topicById(topicId)?.isTaskTopic || topicHasRunningTask(topicId);
  // Switch the pane before fetching: a slow or failed request must never leave
  // the previous topic's chat under the new title.
  if (state.msgCache[topicId]) renderHistory(topicId);
  else { renderStreamEmpty(t('empty.loadingTopic')); mountLiveTurn(); }
  if (forceHistory || !state.msgCache[topicId]) await loadMessages(topicId);
  if (topicId !== curTopicId()) return; // user moved on while this was loading
  loadTodos();
  loadPendingItems();
  loadSupervisor();
  mountLiveTurn();
}
async function loadMessages(topicId, before) {
  const token = (state.topicLoadToken[topicId] || 0) + 1;
  if (!before) {
    state.topicLoadToken[topicId] = token;
    state.topicLoading[topicId] = token;
    state.topicLoadStartedAt[topicId] = Date.now();
  }
  try {
    const data = await apiQ(`/api/topics/${topicId}/messages`, { limit: 50, before });
    if (!before && state.topicLoadToken[topicId] !== token) return;
    // Server returns id-ascending pages; sort defensively so same-second
    // messages never render out of order (id is the stable key).
    data.messages.sort((a, b) => a.id - b.id);
    if (before && state.msgCache[topicId]) {
      state.msgCache[topicId].messages = [...data.messages, ...state.msgCache[topicId].messages];
      state.msgCache[topicId].hasMore = data.hasMore;
    } else {
      state.msgCache[topicId] = { messages: data.messages, hasMore: data.hasMore };
      syncTaskLiveSnapshot(topicId, data.live || null);
      flushBufferedTaskLive(topicId);
      const lf = state.liveFinal && state.liveFinal[state.currentSessionId];
      if (lf && lf.topicId === topicId && lf.messageId != null && data.messages.some((m) => m.id === lf.messageId)) {
        delete state.liveFinal[state.currentSessionId];
      }
    }
  } catch (e) {
    if (!before && state.topicLoadToken[topicId] !== token) return; // a newer load owns the view
    if (!before) {
      delete state.topicLoading[topicId];
      if (topicId === curTopicId() && !state.msgCache[topicId]) {
        $('streamInner').innerHTML = `<div class="empty">${t('empty.loadFailed')}</div><button class="load-more" onclick="loadMessages('${topicId}')">${t('empty.retryLoad')}</button>`;
        restoreLiveAfterHistoryRender(topicId);
      }
      // drop rather than replay: replaying a mid-run event would refetch in a loop
      if (!state.taskLive[topicId]) delete state.taskLiveBuffered[topicId];
      else flushBufferedTaskLive(topicId);
    }
    toast(t('app.restFailed', { msg: esc(e.message) }), 'error');
    return;
  }
  finally {
    if (!before && state.topicLoading[topicId] === token) delete state.topicLoading[topicId];
  }
  if (topicId === curTopicId()) renderHistory(topicId);
}

function invalidateTopicLoad(topicId) {
  state.topicLoadToken[topicId] = (state.topicLoadToken[topicId] || 0) + 1;
}
function updateChatHead() {
  const tp = curTopics().find((x) => x.id === curTopicId());
  $('chatCrumb').textContent = tp ? tp.title : '—';
  $('chatCrumbId').textContent = tp ? `${tp.id} · ${tp.messageCount} msgs` : '';
  // route correction is only meaningful when auto routing is on
  const wr = $('wrongRouteBtn');
  if (wr) wr.style.display = state.routerMode === 'auto' ? '' : 'none';
}

/* ---------------- history rendering ---------------- */
function renderStreamEmpty(text) {
  $('streamInner').innerHTML = `<div class="empty"><div class="big">∞</div>${esc(text)}</div>`;
}
function renderHistory(topicId) {
  const cache = state.msgCache[topicId];
  const inner = $('streamInner');
  const eph = (state.ephemeral && state.ephemeral[topicId]) || [];
  if (!cache || !cache.messages.length) {
    inner.innerHTML = eph.length ? eph.join('') : `<div class="empty"><div class="big">∞</div>${t('empty.noMessages')}</div>`;
    restoreLiveAfterHistoryRender(topicId);
    return;
  }
  let html = '';
  if (cache.hasMore) html += `<button class="load-more" onclick="loadMessages('${topicId}', ${cache.messages[0].id})">${t('turn.loadMore')}</button>`;
  let lastDay = '';
  let pendingToolEvents = null; // tool events live on the user row; render them inside the assistant reply (live-view position)
  const flushPendingTools = () => {
    if (pendingToolEvents) {
      // In-flight turn guard: the running turn's assistant message is not
      // persisted yet, so flushing would render its tools TWICE — once as an
      // orphan group with no assistant shell, once inside the live turn.
      const hasLiveTurn = Object.values(state.turns).some((ts) => !ts.done && ts.topicId === topicId);
      if (!hasLiveTurn) {
        html += `<div class="tool-group-row">${histToolGroupHtml(pendingToolEvents)}</div>`;
      }
      pendingToolEvents = null;
    }
  };
  // A system notice (e.g. supervisor continuation) is "handled" once a later
  // assistant reply exists — its todo snapshot is then history, not current state.
  let lastAssistantIdx = -1;
  cache.messages.forEach((m, i) => { if (m.role === 'assistant') lastAssistantIdx = i; });
  for (const [idx, m] of cache.messages.entries()) {
    if (m.role === 'user' && m.origin === 'system') m._handled = idx < lastAssistantIdx;
    const day = String(m.createdAt || '').slice(0, 10);
    if (day && day !== lastDay) { lastDay = day; flushPendingTools(); html += `<div class="day">${esc(day)}</div>`; }
    if (m.role === 'user' && m.toolEvents && m.toolEvents.length) {
      html += renderMessage(m);
      pendingToolEvents = m.toolEvents;
      continue;
    }
    if (m.role === 'assistant' && pendingToolEvents) {
      html += renderMessage(m, pendingToolEvents);
      pendingToolEvents = null;
      continue;
    }
    flushPendingTools();
    html += renderMessage(m);
  }
  flushPendingTools();
  html += eph.join('');
  inner.innerHTML = html;
  restoreLiveAfterHistoryRender(topicId);
  scrollStream(true);
}

function restoreLiveAfterHistoryRender(topicId) {
  if (!topicId || topicId !== curTopicId()) return;
  const sessionId = state.currentSessionId;
  const lf = state.liveFinal && state.liveFinal[sessionId];
  const cache = state.msgCache[topicId];
  const loadStartedAt = Number(state.topicLoadStartedAt[topicId] || 0);
  const hasFinalMessage = !!(lf && lf.messageId != null && cache && (cache.messages || []).some((m) => m.id === lf.messageId));
  const nullIdAndPostEndFetch = !!(lf && lf.messageId == null && Number.isFinite(lf.endedAtMs) && loadStartedAt >= lf.endedAtMs);
  if (lf && lf.topicId === topicId && (hasFinalMessage || nullIdAndPostEndFetch)) {
    if (lf.root && lf.root.isConnected) lf.root.remove();
    delete state.liveFinal[sessionId];
  }
  const activeFinal = state.liveFinal && state.liveFinal[sessionId];
  if (activeFinal && activeFinal.topicId === topicId && activeFinal.root && !activeFinal.root.isConnected) {
    $('streamInner').appendChild(activeFinal.root);
  }
  mountLiveTurn();
  renderTaskLive(topicId);
}
/* history toolEvents carry {step, tool, ok} only — same collapsed group
   visual as live turns, but cards are header-only (no output to expand).
   NOTE: tool events are persisted against the turn's USER message id. */
function histToolGroupHtml(toolEvents) {
  return `<div class="tool-group"><button class="tg-head" onclick="tgToggle(this)" title="${t('tool.toggle')}">
      <span class="chev">▶</span><span class="tg-ico">🔧</span><span class="tg-label">${t('tool.groupCount', { n: toolEvents.length })}</span>
    </button><div class="tg-body">${toolEvents.map((te) => `<div class="tool static"><button class="tool-head" onclick="this.parentElement.classList.toggle('open')" style="cursor:pointer">
      <span class="tool-ico ${TOOL_CLASS[te.tool] || 'read'}">${TOOL_ICON[te.tool] || '⚙'}</span>
      <span class="tool-name">${esc(te.tool)}</span>
      <span class="tool-arg">${esc((te.args || '').slice(0, 90))}</span>
      <span class="tool-status">${te.ok ? '<span style="color:var(--green)">✓</span>' : '<span style="color:var(--red)">✗</span>'}</span>
    </button>${(() => {
      if (te.tool === 'log_for_user') {
        const payload = parseLogForUserPayload(te.resultPreview || '');
        return payload ? `<div class="tool-body"><div class="out-slot">${pendingCardHtml(payload)}</div></div>` : '';
      }
      return te.args || te.resultPreview ? `<div class="tool-body"><div class="out-slot">${te.args ? `<pre style="color:var(--t-3)">${esc(te.args)}</pre>` : ''}${te.resultPreview ? `<pre>${esc(te.resultPreview)}</pre>` : ''}</div></div>` : '';
    })()}</div>`).join('')}</div></div>`;
}
function parsePersistedSegments(meta) {
  const raw = meta && Array.isArray(meta.segments) ? meta.segments : null;
  if (!raw) return null;
  const out = [];
  for (const seg of raw) {
    if (!seg || typeof seg !== 'object' || typeof seg.type !== 'string') continue;
    if (seg.type === 'text' && typeof seg.text === 'string') {
      out.push({ type: 'text', text: seg.text });
      continue;
    }
    if (seg.type === 'notice' && typeof seg.text === 'string') {
      out.push({ type: 'notice', text: seg.text });
      continue;
    }
    if (seg.type === 'tool' && typeof seg.tool === 'string') {
      out.push({
        type: 'tool',
        tool: seg.tool,
        ok: seg.ok !== false,
        argsSummary: typeof seg.argsSummary === 'string' ? seg.argsSummary : '',
        durationMs: Number(seg.durationMs) || 0,
      });
      continue;
    }
    if (seg.type === 'pending_item' && typeof seg.kind === 'string' && typeof seg.summary === 'string') {
      out.push({
        type: 'pending_item',
        kind: seg.kind,
        summary: seg.summary,
        chosenDefault: typeof seg.chosenDefault === 'string' ? seg.chosenDefault : null,
        impact: typeof seg.impact === 'string' ? seg.impact : null,
      });
    }
  }
  return out.length ? out : null;
}
function renderPersistedSegmentsHtml(segments) {
  return segments.map((seg) => {
    if (seg.type === 'text') {
      return `<div class="md">${md(seg.text)}</div>`;
    }
    if (seg.type === 'notice') {
      return `<div class="sys-mini-notice" style="margin:6px 0;color:var(--t-3);font-size:12px">${esc(seg.text)}</div>`;
    }
    if (seg.type === 'pending_item') {
      return pendingCardHtml({
        kind: seg.kind,
        summary: seg.summary,
        chosen_default: seg.chosenDefault,
        impact: seg.impact,
      });
    }
    const secs = Number.isFinite(seg.durationMs) && seg.durationMs > 0 ? ` · ${fmtSecFromMs(seg.durationMs) || ''}` : '';
    return `<div class="tool static"><button class="tool-head" onclick="this.parentElement.classList.toggle('open')" style="cursor:pointer">
      <span class="tool-ico ${TOOL_CLASS[seg.tool] || 'read'}">${TOOL_ICON[seg.tool] || '⚙'}</span>
      <span class="tool-name">${esc(seg.tool)}</span>
      <span class="tool-arg">${esc((seg.argsSummary || '').slice(0, 90))}${esc(secs)}</span>
      <span class="tool-status">${seg.ok ? '<span style="color:var(--green)">✓</span>' : '<span style="color:var(--red)">✗</span>'}</span>
    </button></div>`;
  }).join('');
}
function fmtSecFromMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  return `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)}s`;
}
function fmtTok(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  if (Math.abs(n) >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n)}`;
}
function buildTimingSummary(timing) {
  if (!timing || typeof timing !== 'object') return '';
  const prep = timing.prep || {};
  const totals = timing.totals || {};
  const model = timing.model || {};
  const tools = timing.tools || {};
  const parts = [];
  const prepSec = fmtSecFromMs(prep.totalMs);
  if (prepSec) {
    const prepBits = [];
    const memSec = fmtSecFromMs(prep.memoryMs); if (memSec) prepBits.push(`${t('timing.mem')} ${memSec}`);
    const kbSec = fmtSecFromMs(prep.kbMs); if (kbSec) prepBits.push(`${t('timing.kb')} ${kbSec}`);
    const web = prep.web || {};
    if (web.ran) {
      const webSec = fmtSecFromMs(web.ms);
      if (webSec) prepBits.push(`${t('timing.web')} ${webSec}${web.timedOut ? ` ${t('timing.timeout')}` : ''}`);
      else prepBits.push(`${t('timing.web')}${web.timedOut ? ` ${t('timing.timeout')}` : ''}`);
    }
    parts.push(`${t('timing.prep')} ${prepSec}${prepBits.length ? ` (${prepBits.join(' · ')})` : ''}`);
  }
  const requests = Array.isArray(model.requests) ? model.requests : [];
  if (requests.length > 0) {
    const firsts = requests
      .map((r) => fmtSecFromMs(r.timeToFirstTokenMs))
      .filter((v) => typeof v === 'string');
    let modelPart = `${t('timing.model')} ${requests.length}${t('timing.steps')}`;
    if (firsts.length > 0) modelPart += `: ${t('timing.first')} ${firsts.join('/')}`;
    parts.push(modelPart);
    const MIN_GEN_MS_FOR_RATE = 500;
    const generationTotals = requests.reduce(
      (acc, r) => {
        if (
          typeof r.outputTokens === 'number' &&
          Number.isFinite(r.outputTokens) &&
          r.outputTokens > 0 &&
          typeof r.totalMs === 'number' &&
          Number.isFinite(r.totalMs) &&
          typeof r.timeToFirstTokenMs === 'number' &&
          Number.isFinite(r.timeToFirstTokenMs)
        ) {
          const genMs = r.totalMs - r.timeToFirstTokenMs;
          if (genMs >= MIN_GEN_MS_FOR_RATE) {
            acc.outputTokens += r.outputTokens;
            acc.genMs += genMs;
          }
        }
        return acc;
      },
      { outputTokens: 0, genMs: 0 },
    );
    if (generationTotals.outputTokens > 0 && generationTotals.genMs > 0) {
      const v = generationTotals.outputTokens / (generationTotals.genMs / 1000);
      parts.push(`${t('timing.generation')} ${v.toFixed(v >= 100 ? 0 : 1)} tok/s`);
    }
    const first = requests[0] || {};
    if (typeof first.inputTokens === 'number') {
      const inTok = fmtTok(first.inputTokens);
      const cacheTok = fmtTok(first.cachedInputTokens);
      if (inTok) {
        parts.push(
          cacheTok
            ? `${t('timing.input')} ${inTok} (${t('timing.cache')} ${cacheTok})`
            : `${t('timing.input')} ${inTok}`,
        );
      }
    }
    const hasInputFromMeta = typeof model.totalInputTokens === 'number' && Number.isFinite(model.totalInputTokens) && model.totalInputTokens >= 0;
    const hasCachedFromMeta = typeof model.totalCachedInputTokens === 'number' && Number.isFinite(model.totalCachedInputTokens) && model.totalCachedInputTokens >= 0;
    const hasInputFromRequests = requests.some((r) => typeof r.inputTokens === 'number' && Number.isFinite(r.inputTokens) && r.inputTokens >= 0);
    const hasCachedFromRequests = requests.some((r) => typeof r.cachedInputTokens === 'number' && Number.isFinite(r.cachedInputTokens) && r.cachedInputTokens >= 0);
    const totalInputTokens = hasInputFromMeta
      ? model.totalInputTokens
      : requests.reduce(
          (sum, r) =>
            typeof r.inputTokens === 'number' && Number.isFinite(r.inputTokens) && r.inputTokens >= 0
              ? sum + r.inputTokens
              : sum,
          0,
        );
    const totalCachedInputTokens = hasCachedFromMeta
      ? model.totalCachedInputTokens
      : requests.reduce(
          (sum, r) =>
            typeof r.cachedInputTokens === 'number' && Number.isFinite(r.cachedInputTokens) && r.cachedInputTokens >= 0
              ? sum + r.cachedInputTokens
              : sum,
          0,
        );
    if (hasInputFromMeta || hasInputFromRequests) {
      const totalInTok = fmtTok(totalInputTokens);
      if (totalInTok) {
        const hasCachedData = hasCachedFromMeta || hasCachedFromRequests;
        if (hasCachedData) {
          const totalCacheTok = fmtTok(totalCachedInputTokens);
          if (totalCacheTok) {
            const pct = totalInputTokens > 0 ? Math.round((totalCachedInputTokens / totalInputTokens) * 100) : null;
            parts.push(
              `${t('timing.turn')} ${totalInTok} (${t('timing.cache')} ${totalCacheTok}${typeof pct === 'number' ? ` · ${pct}%` : ''})`,
            );
          } else {
            parts.push(`${t('timing.turn')} ${totalInTok}`);
          }
        } else {
          parts.push(`${t('timing.turn')} ${totalInTok}`);
        }
      }
    }
  }
  const toolSec = fmtSecFromMs(tools.totalMs);
  if (toolSec) parts.push(`${t('timing.tools')} ${toolSec}`);
  const totalSec = fmtSecFromMs(totals.turnMs);
  if (totalSec) parts.push(`${t('timing.total')} ${totalSec}`);
  return parts.join(' · ');
}
function renderMessage(m, toolEventsOverride) {
  if (m.role === 'user') {
    if (m.origin === 'system') {
      return `<div class="msg system-notice${m._handled ? ' handled' : ''}"><div class="avatar">ⓘ</div><div class="msg-body">
        <div class="bubble"><div class="sys-tag">${esc(t('msg.systemNotice'))}${m._handled ? ` · ${esc(t('msg.noticeHandled'))}` : ''}</div><div class="md">${md(m.content)}</div></div>
        <div class="msg-head" style="margin-top:5px"><time>${esc(timeOf(m.createdAt))}</time></div>
      </div></div>`;
    }
    let route = '';
    // routing is off (manual) by default — trivial manual/override "decisions"
    // are noise; only show real auto-routing (rule/similarity/llm) or corrections
    const via = m.route && m.route.via;
    const showRoute = m.route && (m.route.correctedToTopicId || (via && via !== 'manual' && via !== 'override'));
    if (showRoute) {
      const corrected = m.route.correctedToTopicId;
      route = `<div class="route-tag${corrected ? '' : ' missed'}" ${corrected ? 'style="color:var(--green);background:var(--green-soft);border-color:rgba(76,195,138,.3)"' : ''}>
        <span>${corrected ? t('route.corrected') : t('route.to')}</span> <b>&nbsp;${esc(topicTitle(corrected || m.route.topicId))}</b>
        <span class="conf">${esc(m.route.via || '')}</span>
        ${!corrected && m.route.routeDecisionId ? `<button onclick="openRouteFix(${m.route.routeDecisionId}, this)">${t('route.wrong')}</button>` : ''}
      </div>`;
    }
    return `<div class="msg user"><div class="avatar">Y</div><div class="msg-body">
      <div class="bubble"><div class="md">${md(m.content)}</div>${msgImgsHtml(m.meta && m.meta.images)}</div>${route}
      <div class="msg-head" style="margin-top:5px"><time>${esc(timeOf(m.createdAt))}</time></div>
    </div></div>`;
  }
  if (m.role === 'assistant') {
    /* per-turn meta (new messages; null on old ones): real model, injected
       context panel, mem/conflict status — same visuals as the live turn */
    const meta = m.meta || null;
    const who = meta && meta.model
      ? ((state.modelDisplay && state.modelDisplay[meta.model]) || meta.model)
      : currentModelLabel();
    const inject = meta && meta.injected
      ? `<details class="inject"><summary><span class="chev">▶</span>
          <span>${t('inject.title')}</span><span class="n">${meta.injected.count} · ${meta.injected.tokens} tok</span></summary>
          <div class="inject-body">${(meta.injected.items || []).map((it) => `<div class="inj-item"><span class="kind ${esc(it.kind)}">${esc(it.kind)}</span><span class="lbl">${esc(it.label)}</span></div>`).join('')}</div>
        </details>` : '';
    const segments = parsePersistedSegments(meta);
    const events = toolEventsOverride || m.toolEvents;
    const tools = segments
      ? renderPersistedSegmentsHtml(segments)
      : ((events && events.length) ? histToolGroupHtml(events) : '');
    const reasoning = m.reasoning
      ? `<details class="reasoning"><summary><span class="chev">▶</span>${t('turn.thinking')}</summary><div class="r-body">${esc(m.reasoning)}</div></details>` : '';
    const timing = (m.id != null ? state.turnTimingByMessageId[m.id] : null) || (meta && meta.timing) || null;
    const timingLine = buildTimingSummary(timing);
    const statusLine = meta
      ? `<div class="status-line"><span class="sl">≈ ${m.tokenEstimate} tok</span><span class="sep">·</span>
          <span class="sl mem">${t('topbar.mem')} ${meta.mem ?? 0}</span><span class="sep">·</span>
          <span class="sl conflict">${t('topbar.conflict')} ${meta.conflictCheck ?? 0}</span></div>
          ${timingLine ? `<div class="timing-line" title="${esc(timingLine)}">${esc(timingLine)}</div>` : ''}`
      : `<div class="status-line"><span class="sl">≈ ${m.tokenEstimate} tok</span></div>`;
    return `<div class="msg assistant"><div class="avatar">∞</div><div class="msg-body">
      <div class="msg-head"><span class="who">${esc(who)}</span><time>${esc(timeOf(m.createdAt))}</time>${m.compacted ? `<span class="sl compacted" style="font-family:var(--mono);font-size:10px">↻</span>` : ''}</div>
      ${inject}${reasoning}${tools}${segments ? '' : `<div class="md">${md(m.content)}</div>`}
      ${statusLine}
    </div></div>`;
  }
  return `<div class="msg"><div class="avatar" style="background:var(--bg-3);color:var(--t-3)">·</div><div class="msg-body"><div class="md" style="color:var(--t-3);font-size:12px">${md(m.content)}</div></div></div>`;
}

/* ---------------- live turn ---------------- */
function newTurnState(sessionId, turnId, topicId, userText, userImages, userOrigin) {
  const root = document.createElement('div');
  root.className = 'turn-live';
  const ts = {
    sessionId, turnId, topicId, userText, root,
    content: '', reasoning: '', toolEls: new Map(),
    routeDecisionId: null, done: false,
  };
  if (userText || (userImages && userImages.length)) {
    const u = document.createElement('div');
    const isSystem = userOrigin === 'system';
    u.className = isSystem ? 'msg system-notice' : 'msg user';
    u.innerHTML = `<div class="avatar">${isSystem ? 'ⓘ' : 'Y'}</div><div class="msg-body"><div class="bubble">${isSystem ? `<div class="sys-tag">${esc(t('msg.systemNotice'))}</div>` : ''}${userText ? `<div class="md">${md(userText)}</div>` : ''}${msgImgsHtml(userImages)}</div><div class="route-slot"></div><div class="msg-head" style="margin-top:5px"><time>${esc(timeOf(new Date().toISOString()))}</time></div></div>`;
    root.appendChild(u);
  }
  const a = document.createElement('div');
  a.className = 'msg assistant';
  a.innerHTML = `<div class="avatar">∞</div><div class="msg-body">
    <div class="msg-head"><span class="who">${esc(currentModelLabel())}</span><time class="live-ts"></time><span class="thinking"><i></i><i></i><i></i></span></div>
    <div class="route-slot"></div><div class="inject-slot"></div><div class="reason-slot"></div>
    <div class="blocks"></div><div class="status-slot"></div>
  </div>`;
  root.appendChild(a);
  ts.assistantEl = a;
  ts.routeSlot = root.querySelector('.route-slot');
  ts.injectSlot = a.querySelector('.inject-slot');
  ts.reasonSlot = a.querySelector('.reason-slot');
  ts.blocksEl = a.querySelector('.blocks');
  ts.currentTextEl = null; /* interleaved rendering: text blocks and tool cards in event order */
  ts.statusSlot = a.querySelector('.status-slot');
  ts.headThinking = a.querySelector('.thinking');
  return ts;
}
function hasActiveTurn(sessionId) {
  return Object.values(state.turns).some((ts) => ts.sessionId === sessionId && !ts.done);
}
function mountLiveTurn() {
  // Mount every unfinished turn belonging to the viewed topic (parallel turns
  // on different topics each own a root; only the viewed one is attached).
  const tp = curTopicId();
  for (const ts of Object.values(state.turns)) {
    if (ts.done || ts.sessionId !== state.currentSessionId) continue;
    if (!ts.topicId || (tp && ts.topicId !== tp)) continue;
    if (!ts.root.isConnected) {
      $('streamInner').appendChild(ts.root);
      scrollStream(true);
    }
  }
}
function mountBusyPlaceholders() {
  // hello restored busy sessions: show a placeholder while viewing
  mountLiveTurn();
  updateComposerState();
  renderTopics();
}

function onTurnStart(msg) {
  state.busy[msg.sessionId] = msg.turnId;
  if (state.ephemeral && msg.topicId) delete state.ephemeral[msg.topicId];
  if (typeof msg.queueRemaining === 'number') state.queueCount[msg.sessionId] = msg.queueRemaining;
  // pendingUserText/Images belong to the user's own send: only user-origin
  // turns may consume them. System turns (supervisor/auto-continue/verify)
  // must render their real text — otherwise the user's previous message
  // leaks into the system turn's bubble (stale pendingUserText).
  const isUserOrigin = (msg.origin || 'user') === 'user';
  const userText = msg.sessionId === state.currentSessionId && isUserOrigin
    ? (pendingUserText ?? msg.text ?? null)
    : (msg.text ?? null);
  const userImages = msg.sessionId === state.currentSessionId && isUserOrigin ? pendingUserImages : null;
  if (isUserOrigin) {
    pendingUserText = null;
    pendingUserImages = null;
  }
  const ts = newTurnState(msg.sessionId, msg.turnId, msg.topicId, userText, userImages, msg.origin || 'user');
  state.turns[msg.turnId] = ts;
  if (msg.sessionId === state.currentSessionId) {
    if (!ts.topicId || ts.topicId === curTopicId()) mountLiveTurn();
    updateComposerState();
  }
  renderTopics();
}
function turnOf(msg) { return state.turns[msg.turnId]; }

/* Steer: a user message injected into a running turn (sent while busy). */
function onTurnSteer(msg) {
  const ts = state.turns[msg.turnId];
  if (!ts || ts.done || msg.sessionId !== state.currentSessionId) return;
  const u = document.createElement('div');
  u.className = 'msg user';
  u.innerHTML = `<div class="avatar">Y</div><div class="msg-body"><div class="bubble"><div class="md">${md(msg.text)}</div></div><div class="steer-tag">${t('turn.steerBadge')}</div></div>`;
  ts.root.appendChild(u);
  /* keep chronology: output so far stays ABOVE the interjection; further
     output streams into a continuation block BELOW it */
  if (ts.assistantEl) {
    const c = document.createElement('div');
    c.className = 'msg assistant steer-cont';
    c.innerHTML = `<div class="avatar">∞</div><div class="msg-body"><div class="blocks"></div><div class="status-slot"></div></div>`;
    ts.root.appendChild(c);
    ts.blocksEl = c.querySelector('.blocks');
    ts.statusSlot = c.querySelector('.status-slot');
    ts.currentTextEl = null;
  }
  if (ts.root.isConnected) scrollStream(true);
}

function onRouteDecided(msg) {
  const ts = turnOf(msg);
  state.lastRouteDecision[msg.sessionId] = { routeDecisionId: msg.routeDecisionId, topicId: msg.topicId };
  if (ts) {
    ts.topicId = msg.topicId;
    ts.routeDecisionId = msg.routeDecisionId;
    if (msg.via && msg.via !== 'manual' && msg.via !== 'override') {
      ts.routeSlot.innerHTML = `<div class="route-tag">
      <span>${t('route.to')}</span> <b>&nbsp;${esc(msg.title || topicTitle(msg.topicId))}</b>
      <span class="conf">${esc(t('route.via', { via: msg.via }))}${typeof msg.score === 'number' ? ' · sim ' + msg.score.toFixed(2) : ''}</span>
      <button onclick="openRouteFix(${msg.routeDecisionId}, this)">${t('route.wrong')}</button>
    </div>`;
    }
    // routed to a different topic than viewed → follow it
    if (msg.sessionId === state.currentSessionId && msg.topicId && msg.topicId !== curTopicId()) {
      state.viewTopic[state.currentSessionId] = msg.topicId;
      queueUiStateSave({ viewTopic: { sessionId: state.currentSessionId, topicId: msg.topicId } });
      loadTopics(msg.sessionId).then(() => { renderTopics(); mountLiveTurn(); });
    }
  }
  loadTopics(msg.sessionId);
}
function onMemoryInjected(msg) {
  const ts = turnOf(msg); if (!ts) return;
  const items = (msg.items || []).map((it) => `<div class="inj-item"><span class="kind ${esc(it.kind)}">${esc(it.kind)}</span>${esc(it.label)}<span class="src">${it.tokens} tok</span></div>`).join('');
  ts.injectSlot.innerHTML = `<details class="inject"><summary><span class="chev">▶</span>
    <span>${t('inject.title')}</span><span class="n">${(msg.items || []).length} · ${msg.totalTokens} tok</span></summary>
    <div class="inject-body">${items}</div></details>`;
}
function onStreamDelta(msg) {
  const ts = turnOf(msg); if (!ts) return;
  /* final-reply text starting after tools → collapse the contiguous tool group */
  if (ts.currentGroup) collapseToolGroup(ts);
  if (!ts.currentTextEl) {
    const el = document.createElement('div');
    el.className = 'md stream-text';
    ts.blocksEl.appendChild(el);
    ts.currentTextEl = el;
    el._raw = '';
  }
  ts.currentTextEl._raw += msg.text;
  ts.content += msg.text;
  ts.currentTextEl.innerHTML = md(ts.currentTextEl._raw) + '<span class="cursor"></span>';
  if (ts.headThinking) { ts.headThinking.remove(); ts.headThinking = null; }
  scrollStream();
}
function onStreamReasoning(msg) {
  const ts = turnOf(msg); if (!ts) return;
  ts.reasoning += msg.text;
  if (!ts.reasonEl) {
    ts.reasonSlot.innerHTML = `<details class="reasoning"><summary><span class="chev">▶</span>${t('turn.thinking')}</summary><div class="r-body"></div></details>`;
    ts.reasonEl = ts.reasonSlot.querySelector('.r-body');
  }
  ts.reasonEl.textContent = ts.reasoning;
  scrollStream();
}
/* Follow-bottom is a sticky STATE set by the user's own scrolling, not a
   distance check after content was appended: a large chunk (tool card,
   reasoning, final render) used to push the gap past the threshold and
   permanently stop auto-follow. */
let streamStick = true;
let streamProgrammatic = false;
function initStreamStick() {
  const s = $('stream');
  if (!s || s._stickBound) return;
  s._stickBound = true;
  s.addEventListener('scroll', () => {
    if (streamProgrammatic) { streamProgrammatic = false; return; }
    streamStick = s.scrollHeight - s.scrollTop - s.clientHeight < 80;
  }, { passive: true });
}
function scrollStream(force) {
  const s = $('stream');
  if (!s) return;
  initStreamStick();
  if (force) streamStick = true;
  if (!streamStick) return;
  streamProgrammatic = true;
  s.scrollTop = s.scrollHeight;
}
const TOOL_ICON = { read_file: 'R', list_dir: 'L', glob: 'G', grep: 'G', edit_file: 'E', write_file: 'W', shell: '$', memory_search: 'M', memory_save: 'M', memory_forget: 'M', todo_read: 'T', todo_write: 'T', log_for_user: 'U', web_search: 'W', web_fetch: 'W', kb_search: 'K', kb_read: 'K', kb_outline: 'K', kb_ingest: 'K' };
const TOOL_CLASS = { edit_file: 'edit', write_file: 'edit', shell: 'shell', web_search: 'web', web_fetch: 'web', memory_search: 'mem', memory_save: 'mem', memory_forget: 'mem', kb_ingest: 'edit' };
function argsSummary(tool, args) {
  if (tool === 'shell' && typeof args.command === 'string') return args.command.split('\n')[0].slice(0, 90);
  const keys = ['path', 'file_path', 'command', 'pattern', 'query', 'url', 'content'];
  for (const k of keys) if (typeof args[k] === 'string') return args[k].slice(0, 90);
  const k = Object.keys(args || {})[0];
  return k ? String(args[k]).slice(0, 90) : '';
}
function parseLogForUserPayload(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    if (typeof obj.kind !== 'string' || typeof obj.summary !== 'string') return null;
    return obj;
  } catch {
    return null;
  }
}
function pendingCardHtml(payload) {
  const icon = pendingKindIcon(payload.kind);
  const kindLabel = pendingKindLabel(payload.kind);
  return `<div class="pending-inline-card">
    <div class="pending-inline-head">${icon} ${kindLabel}</div>
    <div class="pending-inline-summary">${esc(payload.summary || '')}</div>
    ${payload.chosen_default ? `<div class="pending-inline-sub">${t('pending.default', { v: esc(payload.chosen_default) })}</div>` : ''}
    ${payload.impact ? `<div class="pending-inline-sub">${t('pending.impact', { v: esc(payload.impact) })}</div>` : ''}
  </div>`;
}
function badgeText(b) { return b === 'auto' ? t('tool.autoApproved') : b === 'always' ? t('tool.always') : t('tool.approvedOnce'); }

/* --- tool groups: contiguous calls render as cards while running,
       then collapse into a one-line "N tool calls · X.Xs" summary --- */
function ensureToolGroup(ts) {
  if (ts.currentGroup) return ts.currentGroup;
  const g = document.createElement('div');
  g.className = 'tool-group open';
  g.innerHTML = `<button class="tg-head" onclick="tgToggle(this)" title="${t('tool.toggle')}">
    <span class="chev">▶</span><span class="tg-ico">🔧</span><span class="tg-label"></span><span class="tg-spin dp-spin">◌</span></button>
    <div class="tg-body"></div>`;
  ts.blocksEl.appendChild(g);
  ts.currentGroup = {
    el: g,
    labelEl: g.querySelector('.tg-label'),
    spinEl: g.querySelector('.tg-spin'),
    bodyEl: g.querySelector('.tg-body'),
    count: 0, startTs: Date.now(), endTs: null,
  };
  return ts.currentGroup;
}
function collapseToolGroup(ts) {
  const grp = ts.currentGroup;
  if (!grp) return;
  grp.el.classList.remove('open');
  if (grp.spinEl) { grp.spinEl.remove(); grp.spinEl = null; }
  const secs = grp.endTs != null ? ((grp.endTs - grp.startTs) / 1000).toFixed(1) : null;
  grp.labelEl.textContent = secs != null
    ? t('tool.groupDone', { n: grp.count, s: secs })
    : t('tool.groupCount', { n: grp.count });
  ts.currentGroup = null;
}
function tgToggle(btn) { btn.parentElement.classList.toggle('open'); }
function toolCardToggle(btn) {
  const card = btn.parentElement;
  card._userTouched = true;
  card.classList.toggle('open');
}

function onToolStart(msg) {
  const ts = turnOf(msg); if (!ts) return;
  ts.currentTextEl = null; /* next delta opens a new text block after this group */
  const cur = ts.root.querySelector('.cursor'); if (cur) cur.remove();
  const grp = ensureToolGroup(ts);
  grp.count++;
  grp.labelEl.textContent = t('tool.groupRunning', { n: grp.count });
  const card = document.createElement('div');
  card.className = 'tool running';
  const shellCtl = msg.tool === 'shell'
    ? `<span class="tool-shell-ctl" data-callid="${esc(msg.callId)}" onclick="event.stopPropagation();requestKillShell(this.dataset.callid, this)">${t('tool.kill')}</span><span class="tool-shell-elapsed mono"></span>`
    : '';
  card.innerHTML = `<button class="tool-head" onclick="toolCardToggle(this)" title="${t('tool.toggle')}">
    <span class="chev">▶</span>
    <span class="tool-ico ${TOOL_CLASS[msg.tool] || 'read'}">${TOOL_ICON[msg.tool] || '⚙'}</span>
    <span class="tool-name">${esc(msg.tool)}</span>
    <span class="tool-arg">${esc(argsSummary(msg.tool, msg.args || {}))}</span>
    ${shellCtl}
    <span class="tool-badge ${msg.badge === 'auto' ? 'auto' : msg.badge === 'always' ? 'always' : 'approved'}">${badgeText(msg.badge)}</span>
    <span class="tool-status" title="${t('tool.running')}"><span class="dp-spin" style="color:var(--route)">◌</span></span>
    <span class="tool-dur"></span></button>
    <div class="tool-body"><pre class="args-view">${esc(JSON.stringify(msg.args || {}, null, 2))}</pre><div class="out-slot"></div></div>`;
  grp.bodyEl.appendChild(card);
  ts.toolEls.set(msg.callId, card);
  if (msg.tool === 'shell') {
    bindRunningShellCard(
      msg.callId,
      card.querySelector('.tool-shell-ctl'),
      card.querySelector('.tool-shell-elapsed'),
      msg.startedAt,
    );
  }
  scrollStream();
}
function onToolEnd(msg) {
  const ts = turnOf(msg); if (!ts) return;
  const card = ts.toolEls.get(msg.callId); if (!card) return;
  unbindRunningShellCard(msg.callId);
  card.classList.remove('running');
  if (ts.currentGroup) ts.currentGroup.endTs = Date.now();
  card.querySelector('.tool-status').innerHTML = msg.ok
    ? '<span style="color:var(--green)">✓</span>' : '<span style="color:var(--red)">✗</span>';
  card.querySelector('.tool-dur').textContent = msg.durationMs != null ? `${msg.durationMs}ms` : '';
  const out = card.querySelector('.out-slot');
  if (msg.ok && msg.tool === 'log_for_user') {
    const payload = parseLogForUserPayload(msg.outputPreview || '');
    out.innerHTML = payload
      ? pendingCardHtml(payload)
      : `<pre>${esc(msg.outputPreview || '')}</pre>`;
  } else {
    out.innerHTML = `<pre>${esc(msg.outputPreview || '')}</pre>${msg.truncated ? `<div class="trunc">${t('tool.trunc2')}</div>` : ''}`;
  }
  if (!msg.ok) card.querySelector('.tool-name').style.color = 'var(--red)';
}
function onShellKillResult(msg) {
  if (!msg.callId) return;
  const info = runningShellCards.get(msg.callId);
  if (!msg.ok) {
    if (info?.actionEl && info.actionEl.isConnected) {
      info.actionEl.classList.remove('pending');
      info.actionEl.textContent = t('tool.kill');
    }
    toast(t('tool.killFailed'), 'warn');
  }
}
function onTurnEnd(msg) {
  const ts = turnOf(msg);
  if (state.busy[msg.sessionId] === msg.turnId) delete state.busy[msg.sessionId];
  if (msg.messageId != null && msg.timing) {
    state.turnTimingByMessageId[msg.messageId] = msg.timing;
  }
  if (ts) {
    ts.done = true;
    collapseToolGroup(ts); /* trailing tool segment collapses at turn end too */
    const cur = ts.root.querySelector('.cursor'); if (cur) cur.remove();
    if (ts.headThinking) { ts.headThinking.remove(); ts.headThinking = null; }
    const st = msg.status || {};
    const meta = msg.meta || null;
    /* Re-render the final turn from the persisted per-turn meta — the same
       source history uses — so live and refreshed views never diverge
       (injection panel incl. KB items, ≈tok status line, model label, time). */
    if (meta && meta.injected) {
      ts.injectSlot.innerHTML = `<details class="inject"><summary><span class="chev">▶</span>
        <span>${t('inject.title')}</span><span class="n">${meta.injected.count} · ${meta.injected.tokens} tok</span></summary>
        <div class="inject-body">${(meta.injected.items || []).map((it) => `<div class="inj-item"><span class="kind ${esc(it.kind)}">${esc(it.kind)}</span><span class="lbl">${esc(it.label)}</span></div>`).join('')}</div>
      </details>`;
    }
    if (meta && meta.model) {
      const whoEl = ts.assistantEl.querySelector('.who');
      if (whoEl) whoEl.textContent = (state.modelDisplay && state.modelDisplay[meta.model]) || meta.model;
    }
    const timeEl = ts.assistantEl.querySelector('.live-ts');
    if (timeEl && msg.createdAt) timeEl.textContent = timeOf(msg.createdAt);
    // known server behavior: status.compacted is always null → read statusLine text
    const compacted = st.statusLine && /compacted/i.test(st.statusLine);
    const firstBit = typeof msg.tokenEstimate === 'number' ? `≈ ${msg.tokenEstimate} tok` : (st.model || '');
    const timingLine = buildTimingSummary(msg.timing || null);
    ts.statusSlot.innerHTML = `<div class="status-line" title="${esc(st.statusLine || '')}">
      <span class="sl">${esc(firstBit)}</span><span class="sep">·</span>
      <span class="sl mem">${t('topbar.mem')} ${st.mem ?? 0}</span><span class="sep">·</span>
      <span class="sl conflict">${t('topbar.conflict')} ${st.conflictCheck ?? 0}</span>
      ${compacted ? `<span class="sep">·</span><span class="sl compacted">${t('status.compacted')}</span>` : ''}
    </div>${timingLine ? `<div class="timing-line" title="${esc(timingLine)}">${esc(timingLine)}</div>` : ''}`;
    if (msg.sessionId === state.currentSessionId) refreshTopbarChips(st);
    /* keep the live DOM as this topic's final render; invalidate the history
       cache so the next visit pulls fresh messages from the server */
    const finalTopic = msg.topicId || ts.topicId;
    if (finalTopic) {
      if (!state.liveFinal) state.liveFinal = {};
      state.liveFinal[msg.sessionId] = {
        topicId: finalTopic,
        root: ts.root,
        messageId: msg.messageId ?? null,
        endedAtMs: Date.now(),
      };
      delete state.msgCache[finalTopic];
      // Refetch only when a response predating the final message is in flight;
      // otherwise keep the live DOM (scroll position, expanded cards) as is.
      const loadInFlight = !!state.topicLoading[finalTopic];
      invalidateTopicLoad(finalTopic);
      if (loadInFlight && msg.sessionId === state.currentSessionId && curTopicId() === finalTopic) {
        void loadMessages(finalTopic);
      }
    }
    delete state.turns[msg.turnId];
  }
  if (msg.sessionId === state.currentSessionId) updateComposerState();
  loadTopics(msg.sessionId);
  loadQuotas(); /* quota changes when the model is used — refresh after each turn (server caches 5min) */
  if (currentPane() === 'memory' && msg.sessionId === state.currentSessionId) loadMemory();
  if (currentPane() === 'todos' && msg.sessionId === state.currentSessionId) loadTodos();
}
function onTurnError(msg) {
  const ts = turnOf(msg);
  if (state.busy[msg.sessionId] === msg.turnId) delete state.busy[msg.sessionId];
  // Quota/rate-limit failure with a key pool available → one-click key switch.
  if (msg.sessionId === state.currentSessionId && /402|429|insufficient|quota|余额|超限|rate.?limit/i.test(msg.error || '')) {
    const keys = currentProviderKeys();
    if (keys.length > 1) {
      toastAction(t('keys.quotaToast'), t('keys.switchKey'), async () => {
        const r = await rotateKey();
        if (r) toast(r.model ? t('keys.switchedWithModel', { key: esc(r.active?.label ?? ''), model: esc(r.model) }) : t('keys.switched', { key: esc(r.active?.label ?? '') }));
      });
    }
  }
  /* errors are not persisted to history — keep an ephemeral notice per topic
     so the bubble survives topics.changed-triggered history reloads */
  const ephTopic = (ts && ts.topicId) || state.viewTopic[msg.sessionId];
  if (ephTopic) {
    if (!state.ephemeral) state.ephemeral = {};
    state.ephemeral[ephTopic] = [...(state.ephemeral[ephTopic] || []),
      `<div class="err-bubble"><b>✕</b> ${esc(msg.error || 'unknown error')}</div>`].slice(-5);
  }
  if (!ts) {
    /* D3: unknown turnId (e.g. events raced a reconnect) — never fail silently */
    toast(t('turn.errorBubble', { msg: esc(msg.error || 'unknown error') }), 'error');
  } else {
    ts.done = true;
    collapseToolGroup(ts);
    if (ts.headThinking) { ts.headThinking.remove(); ts.headThinking = null; }
    const cur = ts.root.querySelector('.cursor'); if (cur) cur.remove();
    ts.statusSlot.innerHTML = `<div class="err-bubble"><b>✕</b> ${esc(msg.error)}</div>`;
    delete state.turns[msg.turnId];
  }
  if (msg.sessionId === state.currentSessionId) updateComposerState();
  loadTopics(msg.sessionId);
}
function refreshTopbarChips(st) {
  $('chipMem').querySelector('b').textContent = st ? (st.mem ?? 0) : '–';
  $('chipConflict').querySelector('b').textContent = st ? (st.conflictCheck ?? 0) : '–';
  const compacted = st && st.statusLine && /compacted/i.test(st.statusLine);
  $('chipCompacted').style.display = compacted ? '' : 'none';
}

/* ---------------- topics.changed ---------------- */
let topicsChangedTimer = null;
function onTopicsChanged(sessionId) {
  loadTopics(sessionId);
  // history reload only when idle (live turns own the stream) and view needs it
  if (sessionId === state.currentSessionId && !hasActiveTurn(sessionId)) {
    clearTimeout(topicsChangedTimer);
    topicsChangedTimer = setTimeout(() => {
      if (sessionId !== state.currentSessionId || hasActiveTurn(sessionId)) return;
      const tp = curTopicId();
      if (!tp) return;
      /* skip topics currently rendered by a completed live turn */
      const lf = state.liveFinal && state.liveFinal[sessionId];
      if (lf && lf.topicId === tp) {
        if (lf.root && lf.root.isConnected) return;
        delete state.liveFinal[sessionId];
      }
      loadMessages(tp);
    }, 400);
  }
  renderWsSwitcher();
}

/* ---------------- approvals ---------------- */
function onApprovalRequest(msg) {
  state.approvals.set(msg.approvalId, msg);
  renderApprovalDock();
  updateComposerState();
  const ts = turnOf(msg);
  if (ts && ts.statusSlot && !ts.statusSlot.innerHTML) ts.statusSlot.innerHTML = `<div class="status-line approval-waiting"><span class="sl conflict">${t('turn.waitingApproval')}</span></div>`;
}
function onApprovalResolved(msg) {
  const approval = state.approvals.get(msg.approvalId);
  state.approvals.delete(msg.approvalId);
  renderApprovalDock();
  updateComposerState();
  if (approval && ![...state.approvals.values()].some((ap) => ap.turnId === approval.turnId)) {
    const ts = state.turns[approval.turnId];
    ts?.statusSlot?.querySelector('.approval-waiting')?.remove();
  }
}
function argsFullPreview(tool, args) {
  args = args || {};
  if (tool === 'shell' && typeof args.command === 'string') return args.command;
  if ((tool === 'edit_file') && (args.old_string || args.new_string || args.oldText || args.newText)) {
    const o = args.old_string ?? args.oldText ?? '';
    const n = args.new_string ?? args.newText ?? '';
    return `--- ${args.path || args.file_path || ''} (old)\n${o}\n+++ (new)\n${n}`;
  }
  if (tool === 'write_file' && typeof args.content === 'string') {
    return `${args.path || args.file_path || ''}\n${args.content}`;
  }
  return JSON.stringify(args, null, 2);
}
function renderApprovalDock() {
  const list = [...state.approvals.values()].filter((a) => a.sessionId === state.currentSessionId);
  const dock = $('approvalDock');
  $('approvalCount').textContent = list.length ? `(${list.length})` : '';
  if (!list.length) { dock.classList.remove('show'); $('approvalList').innerHTML = ''; return; }
  dock.classList.add('show');
  $('approvalList').innerHTML = list.map((a) => {
    const preview = argsFullPreview(a.tool, a.args);
    const long = preview.split('\n').length > 10 || preview.length > 600;
    const pre = `<pre class="args">${esc(preview)}</pre>`;
    return `<div class="approval" data-ap="${a.approvalId}">
      <div class="ap-head">
        <svg class="warn-ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>
        <span>${t('approval.allow')} <code>${esc(a.tool)}</code></span>
      </div>
      <div style="padding:0 12px 8px"><span class="ap-display">${esc(a.display || '')}</span></div>
      ${long ? `<details class="args-fold"><summary>${t('approval.fullArgs')} (${preview.length} chars)</summary>${pre}</details>` : pre}
      <div class="ap-actions">
        <button class="ap-btn yes" onclick="resolveApproval('${a.approvalId}','yes',this)">${t('approval.yes')}</button>
        <button class="ap-btn no" onclick="resolveApproval('${a.approvalId}','no',this)">${t('approval.no')}</button>
        <button class="ap-btn always" onclick="resolveApproval('${a.approvalId}','always',this)">${t('approval.always')}</button>
        <span class="ap-keys"><kbd>y</kbd>/<kbd>n</kbd>/<kbd>a</kbd></span>
      </div>
    </div>`;
  }).join('');
}
function resolveApproval(approvalId, decision, btn) {
  // no optimistic retract — bar is removed only by approval.resolved broadcast
  const bar = btn.closest('.approval');
  bar.querySelectorAll('button').forEach((b) => (b.disabled = true));
  if (!wsSend({ type: 'approval.resolve', approvalId, decision })) {
    bar.querySelectorAll('button').forEach((b) => (b.disabled = false));
    toast(t('app.sendFailed', { msg: 'ws disconnected' }), 'error');
  }
}

/* ---------------- composer / send ---------------- */
let pendingUserText = null;
/* Images staged in the composer: {data (base64, no prefix), mimeType, url (dataURL for previews)}. */
const pendingImages = [];
/* Snapshot handed to the optimistic live-turn bubble at send time. */
let pendingUserImages = null;
const MAX_ATTACH = 4;
const MAX_ATTACH_BYTES = 3 * 1024 * 1024;

function addPendingImages(files) {
  for (const file of files) {
    if (!file.type || !file.type.startsWith('image/')) { toast(t('toast.notImage'), 'warn'); continue; }
    if (pendingImages.length >= MAX_ATTACH) { toast(t('toast.tooManyImages', { n: MAX_ATTACH }), 'warn'); break; }
    if (file.size > MAX_ATTACH_BYTES) { toast(t('toast.imageTooBig', { name: file.name || 'image' }), 'warn'); continue; }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || '');
      const comma = url.indexOf(',');
      if (comma < 0) return;
      if (pendingImages.length >= MAX_ATTACH) { toast(t('toast.tooManyImages', { n: MAX_ATTACH }), 'warn'); return; }
      pendingImages.push({ data: url.slice(comma + 1), mimeType: file.type, url });
      renderAttachChips();
    };
    reader.readAsDataURL(file);
  }
}
function renderAttachChips() {
  const box = $('attachChips');
  if (!box) return;
  box.innerHTML = pendingImages.map((im, i) =>
    `<div class="attach-chip"><img src="${im.url}" alt=""><button data-i="${i}" title="remove">×</button></div>`).join('');
  box.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    pendingImages.splice(Number(b.dataset.i), 1);
    renderAttachChips();
  }));
}
function msgImgsHtml(imgs) {
  if (!imgs || !imgs.length) return '';
  return '<div class="msg-imgs">' + imgs.map((im) =>
    `<img src="${im.url || `data:${im.mimeType};base64,${im.data}`}" alt="image" loading="lazy">`).join('') + '</div>';
}
function updateComposerState() {
  // hello-restored turns exist only in state.busy (no local turn object) — count both
  const busy = hasActiveTurn(state.currentSessionId) || !!state.busy[state.currentSessionId];
  const noSession = !state.currentSessionId;
  // Busy never blocks input: messages queue server-side per session.
  $('composerBox').classList.toggle('disabled', noSession);
  $('sendBtn').style.display = '';
  const queueN = state.queueCount[state.currentSessionId] || 0;
  const pendingAps = [...state.approvals.values()].filter((a) => a.sessionId === state.currentSessionId).length;
  $('composerStatus').innerHTML = busy
    ? (pendingAps
      ? `<span style="color:var(--amber)">⚠ ${t('composer.waitingApproval', { n: pendingAps })}</span> <button class="cbtn" style="color:var(--amber)" onclick="jumpToApprovals()">${t('composer.review')}</button> <button class="cbtn" style="color:var(--red)" onclick="abortTurn()">${t('turn.stop')}</button>`
      : `<span style="color:var(--route)">● ${t('composer.busy')}</span> <span style="color:var(--t-3)">${t('composer.steerHint')}</span>${queueN > 0 ? ` <span style="color:var(--t-3)">${t('composer.queued', { n: queueN })}</span>` : ''} <button class="cbtn" style="color:var(--red)" onclick="abortTurn()">${t('turn.stop')}</button>`)
    : `<span data-i18n="composer.router">${t('composer.router')}</span> <b style="color:${state.routerMode === 'auto' ? 'var(--route)' : 'var(--t-3)'}">${state.routerMode === 'auto' ? t('composer.auto') : t('topbar.manual')}</b>`;
}
function jumpToApprovals() {
  const dock = $('approvalDock');
  dock.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  dock.classList.remove('flash');
  void dock.offsetWidth; // restart animation
  dock.classList.add('flash');
}
function abortTurn() {
  const tp = curTopicId();
  const ts = Object.values(state.turns).find(
    (x) => x.sessionId === state.currentSessionId && !x.done && (!tp || x.topicId === tp),
  );
  const turnId = ts?.turnId ?? state.busy[state.currentSessionId];
  if (turnId) wsSend({ type: 'message.abort', sessionId: state.currentSessionId, turnId });
}
function sendMessage(mode) {
  const input = $('composerInput');
  const text = input.value.trim();
  const imgs = pendingImages.splice(0);
  if (!text && imgs.length === 0) return;
  if (!state.currentSessionId) { toast(t('toast.needSession'), 'warn'); pendingImages.push(...imgs); renderAttachChips(); return; }
  // Busy + Enter = steer into the running turn; busy + Alt+Enter = queue for
  // after the turn; idle = normal send. Server falls back to queue/start when
  // no turn is active on the topic. Image messages never steer (text-only).
  const busy = hasActiveTurn(state.currentSessionId);
  const steer = busy && mode !== 'queue' && imgs.length === 0;
  pendingUserText = steer ? null : text;
  pendingUserImages = !steer && imgs.length ? imgs : null;
  const ok = wsSend({
    type: 'message.send',
    sessionId: state.currentSessionId,
    topicId: state.overrideTopicId || curTopicId() || null,
    text,
    ...(imgs.length ? { images: imgs.map(({ data, mimeType }) => ({ data, mimeType })) } : {}),
    ...(steer ? { mode: 'steer' } : {}),
  });
  if (!ok) {
    toast(t('app.sendFailed', { msg: 'ws disconnected' }), 'error');
    pendingUserText = null; pendingUserImages = null;
    pendingImages.push(...imgs); renderAttachChips();
    return;
  }
  scrollStream(true);
  renderAttachChips();
  input.value = '';
  hidePreview();
  if (state.overrideTopicId) { state.overrideTopicId = null; renderOverrideChip(); }
  updateComposerState();
}

/* route preview (auto mode, debounced 300ms) */
let previewTimer = null;
function onComposerInput() {
  clearTimeout(previewTimer);
  const text = $('composerInput').value.trim();
  if (state.routerMode !== 'auto' || !text || state.overrideTopicId) { hidePreview(); return; }
  previewTimer = setTimeout(() => {
    const reqId = 'r' + (++state.previewReq);
    state.lastPreviewReq = reqId;
    wsSend({ type: 'route.preview', reqId, sessionId: state.currentSessionId, text });
  }, 300);
}
function onRoutePreviewResult(msg) {
  if (msg.reqId !== state.lastPreviewReq) return;
  state.lastPreview = msg;
  const bar = $('routePreview');
  if (msg.topicId === undefined) { hidePreview(); return; }
  bar.className = 'route-preview show';
  bar.innerHTML = `<span class="dot cyan"></span> <span>${t('composer.preview')}</span> <b>${esc(topicTitle(msg.topicId))}</b>
    <span style="color:var(--t-3)">(${msg.via || ''}${typeof msg.sim === 'number' ? ' · sim ' + msg.sim.toFixed(2) : ''}) — ${t('composer.previewHint')}</span>
    <button class="mini-btn" style="height:20px;font-size:10px" onclick="openOverridePicker(this)">${t('route.override', { title: '' }).split('→')[0] || 'override'}</button>`;
}
function hidePreview() { $('routePreview').className = 'route-preview'; $('routePreview').innerHTML = ''; }

/* topic override (forced topicId on next send) */
function renderOverrideChip() {
  const chip = $('overrideChip');
  if (!state.overrideTopicId) { chip.className = 'override-chip'; chip.innerHTML = ''; hidePreview(); return; }
  chip.className = 'override-chip show';
  chip.innerHTML = `<span>⚑ ${t('route.override', { title: esc(topicTitle(state.overrideTopicId)) })}</span>
    <button onclick="clearOverride()">${t('route.overrideClear')}</button>`;
  hidePreview();
}
function clearOverride() { state.overrideTopicId = null; renderOverrideChip(); toast(t('toast.overrideCleared')); }

/* route fix popover (shared by wrong? buttons, header button, override picker) */
let routeFixMode = 'correct'; // 'correct' | 'override'
let routeFixDecisionId = null;
function openRouteFix(decisionId, anchorEl) {
  routeFixMode = 'correct';
  routeFixDecisionId = decisionId;
  openRoutePop(anchorEl);
}
function openOverridePicker(anchorEl) {
  routeFixMode = 'override';
  openRoutePop(anchorEl);
}
function openRoutePop(anchorEl) {
  const pop = $('routeFixPop');
  $('routeFixList').innerHTML = curTopics().map((tp) =>
    `<div class="pop-item" onclick="pickRouteTarget('${tp.id}')">◈ ${esc(tp.title)} <span class="mono">${tp.id.slice(0, 6)}</span></div>`).join('')
    + `<div class="pop-item new" onclick="pickRouteTarget('new')">${t('rf.new')}</div>`;
  const r = anchorEl.getBoundingClientRect();
  pop.style.left = Math.min(r.left, window.innerWidth - 300) + 'px';
  pop.style.top = (r.bottom + 8) + 'px';
  pop.classList.add('open');
}
function pickRouteTarget(targetTopicId) {
  $('routeFixPop').classList.remove('open');
  if (routeFixMode === 'override') {
    if (targetTopicId === 'new') { toast(t('app.comingSoon'), 'warn'); return; }
    state.overrideTopicId = targetTopicId;
    renderOverrideChip();
    toast(t('toast.overrideSet', { title: esc(topicTitle(targetTopicId)) }));
    return;
  }
  if (!routeFixDecisionId) { toast(t('route.noDecision'), 'warn'); return; }
  wsSend({ type: 'route.correct', sessionId: state.currentSessionId, routeDecisionId: routeFixDecisionId, targetTopicId });
  toast(targetTopicId === 'new' ? t('toast.routeMarkedNew') : t('toast.routeCorrected2'));
}

/* ---------------- model pill / chips / topbar ---------------- */
function currentModelLabel() {
  const main = state.modelsData?.main || state.configModels?.main || '';
  const modelId = main.split('/').slice(1).join('/');
  return (state.modelDisplay && state.modelDisplay[main]) || modelId || 'assistant';
}
function renderModelPill() {
  const main = state.modelsData?.main || state.configModels?.main || '';
  const modelId = main.split('/').slice(1).join('/');
  const label = (state.modelDisplay && state.modelDisplay[main]) || modelId || '—';
  $('modelPillName').textContent = label;
  $('modelPill').title = main ? `${t('topbar.switchModel')} — ${main}` : t('topbar.switchModel');
  // assistant labels mirror the active model — refresh the visible history on switch
  if (state._lastModelLabel !== undefined && state._lastModelLabel !== label
      && curTopicId() && state.msgCache[curTopicId()]) {
    renderHistory(curTopicId());
  }
  state._lastModelLabel = label;
  renderKeyPill();
}

/* ---------------- API key pool (key = subscription; switch restores last model) ---------------- */
function currentProviderId() {
  const main = state.modelsData?.main || state.configModels?.main || '';
  return main.split('/')[0] || '';
}
function currentProviderKeys() {
  const pid = currentProviderId();
  const entry = (state.keysData || []).find((p) => p.provider === pid);
  return entry?.keys || [];
}
function renderKeyPill() {
  const pill = $('keyPill');
  if (!pill) return;
  const allGroups = (state.keysData || []).filter((p) => (p.keys || []).length > 0);
  if (allGroups.length === 0) {
    pill.style.display = 'none';
    return;
  }
  const keys = currentProviderKeys();
  const active = keys.find((k) => k.active);
  pill.style.display = '';
  $('keyPillName').textContent = active ? active.label : t('keys.pickSubscription');
  pill.title = active
    ? `${t('topbar.switchKey')} — ${active.label}${active.lastModel ? ` (${active.lastModel})` : ''}`
    : t('topbar.switchKey');
}
function toggleKeySel() {
  const pop = $('keySelPop');
  const willOpen = !pop.classList.contains('open');
  document.querySelectorAll('.msel-pop').forEach((p) => { p.classList.remove('open'); });
  if (willOpen) {
    renderKeySelList();
    pop.classList.add('open');
  }
}
function renderKeySelList() {
  // Global subscription switcher: every key across all providers, each with
  // the model last used with it. Click = activate key + restore its model.
  const groups = (state.keysData || []).filter((p) => (p.keys || []).length > 0);
  const currentPid = currentProviderId();
  $('keySelList').innerHTML = groups.map((p) => `
    <div class="mp-pname" style="padding:7px 9px 3px">${esc(p.provider)}</div>
    ${p.keys.map((k) => {
      const isCurrent = p.provider === currentPid && k.active;
      return `<div class="mp-model ${isCurrent ? 'current' : ''}" onclick="pickKey('${p.provider}','${k.id}')">
        <span class="check">${isCurrent ? '✓' : ''}</span>
        <span class="m-id">${esc(k.label)}<span class="m-spec">${esc(k.lastModel || t('keys.noModel'))}</span></span>
        <span class="m-info">${esc(k.masked)}</span>
      </div>`;
    }).join('')}`).join('') || `<div style="padding:14px;text-align:center;color:var(--t-3);font-size:11px">${t('keys.empty')}</div>`;
}
async function pickKey(providerId, keyId) {
  $('keySelPop').classList.remove('open');
  try {
    const r = await api(`/api/providers/${providerId}/keys/${keyId}/activate`, { method: 'POST' });
    await loadKeys();
    await loadModelsData();
    await loadConfigModels();
    renderKeyPill();
    const label = (r.keys || []).find((k) => k.id === keyId)?.label ?? '';
    toast(r.model ? t('keys.switchedWithModel', { key: esc(label), model: esc(r.model) }) : t('keys.switched', { key: esc(label) }));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function rotateKey() {
  const pid = currentProviderId();
  try {
    const r = await api(`/api/providers/${pid}/keys/rotate`, { method: 'POST' });
    await loadKeys();
    await loadModelsData();
    await loadConfigModels();
    renderKeyPill();
    return r;
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); return null; }
}
window.pickKey = pickKey;
function renderRouterSeg() {
  document.querySelectorAll('#routerSeg button').forEach((b) => {
    const on = b.dataset.mode === state.routerMode;
    b.classList.toggle('on', on);
    b.classList.toggle('auto', on && b.dataset.mode === 'auto');
  });
  document.querySelectorAll('#settingsRouterSeg button').forEach((b) => {
    b.classList.toggle('on', b.dataset.mode === state.routerMode);
    b.classList.toggle('auto', b.dataset.mode === state.routerMode && b.dataset.mode === 'auto');
  });
  updateComposerPh();
  updateComposerState();
}
/* D1: composer placeholder follows router mode */
function updateComposerPh() {
  $('composerInput').placeholder = t(state.routerMode === 'auto' ? 'composer.phAuto' : 'composer.phManual');
}
async function setRouterMode(mode) {
  try {
    await api('/api/config/router', { method: 'PUT', body: { mode } });
    state.routerMode = mode;
    renderRouterSeg();
    toast(mode === 'auto' ? t('toast.routerAuto') : t('toast.routerManual'));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function showStats() {
  if (!state.currentSessionId) { toast(t('toast.needSession'), 'warn'); return; }
  try {
    const s = await apiQ('/api/route/stats', { sessionId: state.currentSessionId });
    if (!s.total) { toast(t('toast.statsEmpty')); return; }
    toast(t('toast.stats', { acc: s.accuracy != null ? (s.accuracy * 100).toFixed(1) + '%' : '—', total: s.total, corrected: s.corrected }));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function compactTopic() {
  const tp = curTopicId();
  if (!tp) { toast(t('sidebar.noTopicsShort'), 'warn'); return; }
  try {
    await api(`/api/topics/${tp}/compact`, { method: 'POST' });
    toast(t('toast.compactAccepted'));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}

/* ---------------- inspector panels ---------------- */
const PANES = ['todos', 'memory', 'kb', 'rules', 'supervisor'];
function currentPane() { return document.querySelector('.insp-tab.on')?.dataset.pane || 'todos'; }
function switchPane(name) {
  if (name === 'tasks') name = 'todos'; // Tasks tab merged into the Todos pane (activity section)
  document.getElementById('inspector').classList.add('force');
  document.querySelectorAll('.insp-tab').forEach((x) => x.classList.toggle('on', x.dataset.pane === name));
  document.querySelectorAll('.insp-pane').forEach((x) => x.classList.toggle('on', x.dataset.pane === name));
  if (name === 'memory') loadMemory();
  if (name === 'kb') loadKb();
  if (name === 'todos') { loadTodos(); loadTasks(); }
  if (name === 'rules') loadRules();
  if (name === 'supervisor') loadSupervisor();
}

/* memory */
let memSearchTimer = null;
async function loadMemory(query) {
  if (!state.currentSessionId) return;
  try {
    const data = await apiQ('/api/memory', { sessionId: state.currentSessionId, topicId: curTopicId(), query });
    renderMemory(data.facts || [], data.chunks || []);
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
function renderMemory(facts, chunks = []) {
  const proposed = facts.filter((f) => f.status === 'proposed');
  const confirmed = facts.filter((f) => f.status === 'confirmed');
  $('memStatFacts').textContent = facts.length;
  $('memStatProposed').textContent = proposed.length;
  $('memStatConfirmed').textContent = confirmed.length;
  $('cntMemory').textContent = facts.length || '';
  const typeLabel = (type) => {
    if (type === 'convention') return t('mem.type.convention');
    return type;
  };
  const factHtml = (f) => {
    const suspended = f.type === 'convention'
      && f.status === 'proposed'
      && Number(f.failCount || 0) >= 5
      && Number(f.failCount || 0) > 2 * Number(f.successCount || 0);
    return `<div class="fact" id="fact-${f.id}">
    <div class="f-top"><div class="f-text">${esc(f.content)} <span class="mono">· f_${f.id}</span></div></div>
    <div class="f-meta">
      <span class="st ${f.status === 'proposed' ? 'proposed' : 'confirmed'}">${esc(f.status)}</span>
      <span>${esc(typeLabel(f.type))}</span><span>·</span><span class="scope ${esc(f.scope)}">${esc(f.scope)}</span><span>·</span><span>${esc(dayOf(f.createdAt))}</span>
      ${f.type === 'convention' ? `<span>·</span><span>${esc((f.appliesTo || []).join(', ') || '-')}</span><span>·</span><span>ok ${Number(f.successCount || 0)} / fail ${Number(f.failCount || 0)}</span>${suspended ? `<span>·</span><span>${esc(t('mem.convention.suspended'))}</span>` : ''}` : ''}
      <span class="f-acts">
        ${f.status === 'proposed' ? `<button class="confirm" onclick="memConfirm(${f.id})">${t('mem.confirm')}</button>` : ''}
        <button class="forget" onclick="memForget(${f.id})">${t('mem.forget')}</button>
      </span>
    </div></div>`;
  };
  $('memProposed').innerHTML = proposed.map(factHtml).join('') || `<div class="empty" style="padding:10px">${t('empty.memory')}</div>`;
  $('memConfirmed').innerHTML = confirmed.map(factHtml).join('') || `<div class="empty" style="padding:10px">${t('empty.memory')}</div>`;
  const chunkEl = $('memChunks');
  if (chunkEl) {
    $('memChunkCount').textContent = chunks.length || '';
    chunkEl.innerHTML = chunks.map((c) => `<div class="fact" style="opacity:.85">
      <div class="f-top"><div class="f-text" style="font-size:11px">${esc(c.preview)}${c.preview.length >= 200 ? '…' : ''}</div></div>
      <div class="f-meta"><span style="color:var(--route)">${esc(c.topicTitle || c.topicId)}</span><span>·</span><span>${esc(dayOf(c.createdAt))}</span></div>
    </div>`).join('') || `<div class="empty" style="padding:10px">${t('empty.memory')}</div>`;
  }
}
async function memConfirm(id) {
  try {
    await api(`/api/memory/${id}/confirm?sessionId=${state.currentSessionId}`, { method: 'POST' });
    toast(t('toast.factConfirmed'));
    loadMemory($('memSearch').value.trim() || undefined);
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function memForget(id) {
  try {
    await api(`/api/memory/${id}?sessionId=${state.currentSessionId}`, { method: 'DELETE' });
    toast(t('toast.forgotten'));
    loadMemory($('memSearch').value.trim() || undefined);
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}

/* kb */
async function loadKb() {
  if (!state.currentSessionId) return;
  try {
    const data = await apiQ('/api/kb/tree', { sessionId: state.currentSessionId });
    renderKb(data.domains || []);
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
  loadKbSuggestions();
}
async function loadKbSuggestions() {
  if (!state.currentSessionId) return;
  try {
    const data = await apiQ('/api/kb/suggestions', { sessionId: state.currentSessionId });
    renderKbSuggestions(data.suggestions || []);
  } catch { /* suggestions are best-effort */ }
}
function renderKbSuggestions(list) {
  const el = $('kbSuggestions');
  if (!el) return;
  if (!list.length) { el.style.display = 'none'; el.innerHTML = ''; return; }
  el.style.display = 'flex';
  el.innerHTML = `<div class="sec-title"><span>${t('kb.suggested')}</span></div>` + list.map((s) => `
    <div class="domain" style="padding:9px 11px;border:1px dashed var(--line);border-radius:9px">
      <div style="display:flex;align-items:center;gap:8px"><span class="d-ico">✦</span><span class="d-name">${esc(s.name)}</span>
      <span class="d-count">${t('kb.suggestedNodes', { n: s.nodes })}</span></div>
      <div style="display:flex;gap:6px;margin-top:7px">
        ${s.buildState === 'building'
          ? `<span class="mini-btn" style="opacity:.75;pointer-events:none">⏳ ${t('kb.building', { id: s.buildTaskId })}</span>`
          : `<button class="mini-btn" onclick="kbSuggestionAct(${s.id},'accept')">${t('kb.accept')}</button>
             <button class="mini-btn" style="opacity:.7" onclick="kbSuggestionAct(${s.id},'dismiss')">${t('kb.dismiss')}</button>`}
      </div>
    </div>`).join('');
}
async function kbSuggestionAct(id, action) {
  try {
    const r = await api(`/api/kb/suggestions/${id}/${action}?sessionId=${state.currentSessionId}`, { method: 'POST' });
    if (action === 'accept') toast(t('kb.buildStarted', { id: r.taskId }));
    loadKbSuggestions();
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
window.kbSuggestionAct = kbSuggestionAct;
function renderKb(domains) {
  $('kbStatDomains').textContent = domains.length;
  $('kbStatNodes').textContent = domains.reduce((a, d) => a + (d.level1 || 0) + (d.level2 || 0) + (d.level3 || 0), 0);
  $('kbStatChunks').textContent = domains.reduce((a, d) => a + (d.chunks || 0), 0);
  $('cntKb').textContent = domains.length || '';
  $('kbTree').innerHTML = domains.map((d) => `<div class="domain" style="padding:9px 11px">
    <div style="display:flex;align-items:center;gap:8px"><span class="d-ico">◈</span><span class="d-name">${esc(d.name)}</span>
    <span class="d-count">${t('kb.levels', { l1: d.level1, l2: d.level2, l3: d.level3, chunks: d.chunks })}</span></div>
  </div>`).join('') || `<div class="empty" style="padding:14px">${t('empty.kb')}</div>`;
}

/* todos */
async function loadTodos() {
  const tp = curTopicId();
  $('todoTopic').textContent = tp ? topicTitle(tp) : '—';
  if (!tp) { renderTodos([]); return; }
  try {
    const data = await api(`/api/topics/${tp}/todos`);
    renderTodos(data.todos || []);
  } catch { renderTodos([]); }
}
function renderTodos(todos) {
  $('cntTodos').textContent = todos.length || '';
  const done = todos.filter((x) => x.status === 'done' || x.status === 'blocked').length;
  $('todoProgress').style.width = todos.length ? Math.round((done / todos.length) * 100) + '%' : '0%';
  $('todoProgressText').textContent = todos.length ? t('todo.progressN', { done, total: todos.length }) : '';
  $('todoList').innerHTML = todos.map((td, i) => `<div class="todo ${td.status === 'done' ? 'done' : ''} ${td.status === 'blocked' ? 'blocked' : ''}">
    <span class="cb ${td.status === 'in_progress' ? 'inprog' : ''}" onclick="todoToggle(${i})">${td.status === 'done' ? '✓' : td.status === 'blocked' ? '⛔' : td.status === 'in_progress' ? '◐' : ''}</span>
    <span class="t-text">${esc(td.content)}${td.status === 'blocked' && td.blocker ? `<div class="t-blocker">${esc(td.blocker)}</div>` : ''}</span>
    <button class="del" onclick="todoDelete(${i})">✕</button>
  </div>`).join('') || `<div class="empty" style="padding:12px">${t('empty.todos')}</div>`;
  state.currentTodos = todos;
}
async function loadPendingItems() {
  const tp = curTopicId();
  if (!tp) {
    renderPendingItems([]);
    return;
  }
  try {
    const data = await api(`/api/topics/${tp}/pending-items`);
    const items = data.items || [];
    state.pendingItemsByTopic[tp] = items;
    state.pendingOpenCountByTopic[tp] = data.openCount || items.length || 0;
    renderPendingItems(items);
  } catch {
    renderPendingItems(state.pendingItemsByTopic[tp] || []);
  }
}
function pendingKindLabel(kind) {
  if (kind === 'assumption') return t('pending.kind.assumption');
  if (kind === 'decision_needed') return t('pending.kind.decision');
  return t('pending.kind.action');
}
function pendingKindIcon(kind) {
  if (kind === 'assumption') return '◇';
  if (kind === 'decision_needed') return '⚑';
  return '☑';
}
function renderPendingItems(items) {
  const chip = $('pendingChip');
  const text = $('pendingChipText');
  const n = items.length;
  if (!chip || !text) return;
  text.textContent = t('pending.chip', { n });
  chip.style.display = n > 0 ? '' : 'none';
  const list = $('pendingList');
  if (!list) return;
  list.innerHTML = items.map((item) => `
    <div class="pending-row">
      <div class="pending-row-top"><span class="k">${pendingKindIcon(item.kind)} ${pendingKindLabel(item.kind)}</span></div>
      <div class="pending-row-summary">${esc(item.summary || '')}</div>
      ${item.chosen_default ? `<div class="pending-row-sub">${t('pending.default', { v: esc(item.chosen_default) })}</div>` : ''}
      ${item.impact ? `<div class="pending-row-sub">${t('pending.impact', { v: esc(item.impact) })}</div>` : ''}
      <div class="pending-row-act"><button class="mini-btn" onclick="resolvePendingItem(${Number(item.id)})">${t('pending.resolve')}</button></div>
    </div>
  `).join('') || `<div class="empty" style="padding:10px">${t('pending.empty')}</div>`;
}
async function resolvePendingItem(id) {
  try {
    await api(`/api/pending-items/${id}/resolve`, { method: 'POST' });
    await loadPendingItems();
  } catch (e) {
    toast(t('app.restFailed', { msg: esc(e.message) }), 'error');
  }
}
function togglePendingPanel() {
  const panel = $('pendingPanel');
  if (!panel) return;
  panel.classList.toggle('open');
  if (panel.classList.contains('open')) {
    loadPendingItems();
  }
}
function supervisorStateLabel(stateName) {
  if (stateName === 'running') return t('patrol.status.running');
  if (stateName === 'advancing') return t('patrol.status.advancing');
  if (stateName === 'parked') return t('patrol.status.parked');
  if (stateName === 'attention') return t('patrol.status.attention');
  if (stateName === 'error') return t('patrol.status.error');
  return t('patrol.status.normal');
}
function supervisorStateEmoji(stateName) {
  if (stateName === 'running') return '●';
  if (stateName === 'advancing') return '◐';
  if (stateName === 'parked') return '⏸';
  if (stateName === 'attention') return '⚠';
  if (stateName === 'error') return '✕';
  return '🟢';
}
function durationMin(startedAt) {
  const d = parseTs(startedAt);
  if (!d) return '—';
  return `${Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000))}m`;
}
function renderSupervisorChip() {
  const chip = $('supervisorChip');
  const text = $('supervisorChipText');
  if (!chip || !text) return;
  const summary = state.patrolSummary;
  if (!summary) {
    chip.style.display = 'none';
    return;
  }
  const status = summary.mostSevere || null;
  if (!status) {
    text.textContent = `${supervisorStateEmoji('normal')} ${t('patrol.chip.globalNormal')}`;
  } else {
    text.textContent = `${supervisorStateEmoji(status)} ${t('patrol.chip.global', {
      w: Number(summary.activeWorkspaceCount || 0),
      a: Number(summary.attentionTopicCount || 0),
    })}`;
  }
  chip.style.display = '';
  renderSupervisorChipDropdown(summary.workspaces || []);
}

function renderSupervisorChipDropdown(workspaces) {
  const list = $('supervisorChipList');
  if (!list) return;
  const groups = (workspaces || []).filter((ws) => Array.isArray(ws.topics) && ws.topics.length > 0);
  if (!groups.length) {
    list.innerHTML = `<div class="mcp-empty">${esc(t('patrol.dropdown.empty'))}</div>`;
    return;
  }
  list.innerHTML = groups.map((ws) => `
    <div class="patrol-row-sub" style="padding:8px 10px 4px;font-weight:600">${esc(ws.workspaceName || ws.workspaceId || '')}</div>
    ${ws.topics.map((tp) => `
      <div class="patrol-row" data-workspace-id="${esc(ws.workspaceId)}" data-topic-id="${esc(tp.topicId)}">
        <span class="patrol-row-icon st-${esc(tp.status || '')}">${esc(supervisorStateEmoji(tp.status || 'normal'))}</span>
        <span class="patrol-row-body">
          <span class="patrol-row-title">${esc(tp.topicTitle || tp.topicId)}</span>
          <span class="patrol-row-sub">${esc(tp.latestObservation || t('patrol.dropdown.noNote'))}</span>
        </span>
        ${tp.status === 'parked'
          ? ''
          : `<button class="mini-btn" data-park-topic-id="${esc(tp.topicId)}" onclick="event.stopPropagation(); parkTopicPatrol('${esc(tp.topicId)}')">${t('patrol.stop')}</button>`}
      </div>
    `).join('')}
  `).join('');
  list.querySelectorAll('.patrol-row[data-topic-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const topicId = btn.getAttribute('data-topic-id');
      const workspaceId = btn.getAttribute('data-workspace-id');
      if (!topicId) return;
      closeSupervisorChipDropdown();
      if (workspaceId && state.currentSessionId === workspaceId) {
        selectTopic(topicId, { forceHistory: false });
      } else {
        if (!workspaceId) return;
        state.viewTopic[workspaceId] = topicId;
        switchWorkspace(workspaceId);
      }
    });
  });
}

function toggleSupervisorChipDropdown(e) {
  if (e) e.stopPropagation();
  const pop = $('supervisorChipPop');
  if (!pop) return;
  const opening = pop.style.display === 'none' || !pop.style.display;
  pop.style.display = opening ? 'block' : 'none';
  if (opening) {
    void loadPatrolSummary();
  }
}

function closeSupervisorChipDropdown() {
  const pop = $('supervisorChipPop');
  if (!pop) return;
  pop.style.display = 'none';
}

function renderTopicPatrolBar(data) {
  const bar = $('topicPatrolBar');
  if (!bar) return;
  const topicId = curTopicId();
  const chain = data?.chain || null;
  if (!topicId || !chain || !chain.chainStatus) {
    bar.style.display = 'none';
    return;
  }
  const status = chain.chainStatus;
  // Default to collapsed when the bar first appears; only an explicit user
  // expand (stored false) opens it.
  const collapsed = state.patrolCollapsedByTopic[topicId] !== false;
  bar.classList.toggle('compact', collapsed);
  bar.style.display = '';
  $('topicPatrolTitle').textContent = `🛡 ${t('insp.supervisor')} · ${supervisorStateLabel(status)}`;
  $('topicPatrolSummary').textContent = status === 'parked'
    ? t('patrol.topic.parked')
    : `${data.progress?.done || 0}/${data.progress?.total || 0} · ${durationMin(chain.startedAt)}`;
  $('topicPatrolProgress').textContent = `${t('supervisor.progress')}: ${data.progress?.done || 0}/${data.progress?.total || 0} · ${durationMin(chain.startedAt)}`;
  const runningTasks = (data.tasks || []).filter((task) => task.status === 'running');
  $('topicPatrolTasks').textContent = runningTasks.length
    ? runningTasks.map((task) => t('patrol.topic.taskRunning', { id: task.id, m: durationMin(task.updatedAt) })).join(' · ')
    : t('patrol.topic.noTasks');
  const patrolDecisions = (data.decisions || []).filter((d) => d.mode === 'mid_turn' || d.mode === 'fallback').slice(0, 2);
  $('topicPatrolCalls').textContent = patrolDecisions.length
    ? patrolDecisions.map((d) => (d.observations || []).join(' | ') || d.mode).join(' · ')
    : t('patrol.topic.noPatrol');
  $('topicPatrolObservation').textContent = chain.latestObservation || t('patrol.dropdown.noNote');
  const amendments = Array.isArray(chain.amendments) ? chain.amendments : [];
  $('topicPatrolGoal').textContent = `${t('supervisor.goal')}: ${chain.goal || ''}${amendments.length ? ` · ${amendments.join(' / ')}` : ''}`;
  const log = (data.decisions || []).slice(0, 3).map((d) => `${timeOf(d.createdAt || '')} ${d.mode} ${d.status}`).join(' · ');
  const stopAction = (status !== 'parked' && (status === 'running' || status === 'advancing' || status === 'attention'))
    ? ` · <button class="mini-btn" onclick="parkTopicPatrol('${esc(curTopicId() || '')}')">${t('patrol.stop')}</button>`
    : '';
  $('topicPatrolLog').innerHTML = `${esc(log || t('supervisor.logEmpty'))}${stopAction}`;
}

async function parkTopicPatrol(topicId) {
  if (!topicId) return;
  try {
    await api(`/api/topics/${topicId}/supervisor/park`, { method: 'POST' });
    await loadSupervisor();
    await loadPatrolSummary();
  } catch (e) {
    toast(t('app.restFailed', { msg: esc(e.message) }), 'error');
  }
}
window.parkTopicPatrol = parkTopicPatrol;

async function loadPatrolSummary() {
  try {
    state.patrolSummary = await api('/api/patrol/summary');
  } catch {
    state.patrolSummary = null;
  }
  renderSupervisorChip();
}
function renderSupervisorPanel(data) {
  const goalEl = $('supervisorGoal');
  const progressEl = $('supervisorProgress');
  const tasksEl = $('supervisorTasks');
  const patrolsEl = $('supervisorPatrols');
  const logEl = $('supervisorLog');
  if (!goalEl || !progressEl || !tasksEl || !patrolsEl || !logEl) return;
  const chain = data?.chain || null;
  if (!chain) {
    goalEl.innerHTML = `<div class="empty">${t('supervisor.empty')}</div>`;
    progressEl.textContent = '—';
    tasksEl.innerHTML = `<div class="empty">${t('supervisor.tasksEmpty')}</div>`;
    patrolsEl.innerHTML = `<div class="empty">${t('supervisor.patrolEmpty')}</div>`;
    logEl.innerHTML = `<div class="empty">${t('supervisor.logEmpty')}</div>`;
    return;
  }
  const amendments = Array.isArray(chain.amendments) ? chain.amendments : [];
  goalEl.innerHTML = `<div class="pending-row-summary">${esc(chain.goal || '')}</div>${
    amendments.length ? `<div class="pending-row-sub">${amendments.map((a) => `+ ${esc(a)}`).join('<br>')}</div>` : ''
  }`;
  progressEl.textContent = `${data.progress?.done || 0}/${data.progress?.total || 0} · ${durationMin(chain.startedAt)}`;
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  tasksEl.innerHTML = tasks.map((x) =>
    `<div class="pending-row-sub">#${x.id} · ${esc(x.status)} · rev ${Number(x.revisionCount || 0)} · ${esc(timeOf(x.updatedAt || ''))}</div>`
  ).join('') || `<div class="empty">${t('supervisor.tasksEmpty')}</div>`;
  patrolsEl.innerHTML = `<div class="pending-row-sub">${t('supervisor.patrolPlaceholder')}</div>`;
  const decisions = Array.isArray(data.decisions) ? data.decisions : [];
  logEl.innerHTML = decisions.map((d) =>
    `<div class="pending-row-sub">${esc(timeOf(d.createdAt || ''))} · ${esc(d.mode || '')} · ${esc(d.status || '')} · ${esc((d.observations || []).join(' | '))}</div>`
  ).join('') || `<div class="empty">${t('supervisor.logEmpty')}</div>`;
}
async function loadSupervisor() {
  const tp = curTopicId();
  if (!tp) {
    renderSupervisorChip();
    renderTopicPatrolBar(null);
    return;
  }
  try {
    const data = await api(`/api/topics/${tp}/supervisor`);
    state.supervisorByTopic[tp] = data;
    const topics = state.topics[state.currentSessionId] || [];
    state.topics[state.currentSessionId] = topics.map((item) => item.id === tp
      ? {
        ...item,
        ...(data?.chain?.chainStatus !== undefined ? { chainStatus: data.chain.chainStatus } : {}),
        ...(typeof data?.chain?.latestObservation === 'string' ? { supervisorNote: data.chain.latestObservation } : {}),
      }
      : item);
    renderSupervisorChip();
    renderTopicPatrolBar(data);
    renderSupervisorPanel(data);
  } catch {
    const data = state.supervisorByTopic[tp] || null;
    renderSupervisorChip();
    renderTopicPatrolBar(data);
    renderSupervisorPanel(data);
  }
}
function openSupervisorPane() { switchPane('supervisor'); }
async function putTodos(todos) {
  const tp = curTopicId();
  if (!tp) return;
  try {
    await api(`/api/topics/${tp}/todos`, { method: 'PUT', body: { todos } });
    toast(t('toast.todoSaved'));
    loadTodos();
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
function todoToggle(i) {
  const todos = (state.currentTodos || []).map((x, j) => {
    if (j !== i) return x;
    if (x.status === 'done' || x.status === 'blocked') return { ...x, status: 'pending', blocker: undefined };
    return { ...x, status: 'done' };
  });
  putTodos(todos);
}
function todoDelete(i) {
  putTodos((state.currentTodos || []).filter((_, j) => j !== i));
}
function todoAdd() {
  const v = $('todoAddInput').value.trim();
  if (!v || !curTopicId()) return;
  $('todoAddInput').value = '';
  putTodos([...(state.currentTodos || []), { content: v, status: 'pending' }]);
}

/* tasks */
async function loadTasks() {
  if (!state.currentSessionId) return;
  try {
    const data = await apiQ('/api/tasks', { sessionId: state.currentSessionId });
    state.tasks[state.currentSessionId] = data.tasks || [];
    renderTasks();
  } catch { /* panel stays */ }
}
function renderTasks() {
  const tasks = state.tasks[state.currentSessionId] || [];
  const active = tasks.filter((x) => x.status === 'queued' || x.status === 'running').length;
  /* active-task badge now lives on the Todos tab (Tasks tab merged into Todos pane) */
  const badge = $('cntTasks');
  badge.textContent = active || '';
  badge.style.display = active ? '' : 'none';
  $('tasksBadge').style.display = active ? '' : 'none';
  $('tasksBadge').textContent = active;
  $('taskList').innerHTML = tasks.map((tk) => `<div class="task" ${tk.status === 'done' || tk.status === 'failed' || tk.status === 'canceled' || tk.status === 'interrupted' ? 'style="opacity:.75"' : ''}>
    <div class="tk-top"><span class="tk-id">#${tk.id}</span><span class="tk-title">${esc(tk.prompt)}</span>
      <span class="st ${esc(tk.status)}">${tk.status === 'running' ? '● ' : ''}${esc(tk.status)}</span></div>
    <div class="tk-meta"><span>${esc(dayOf(tk.createdAt))}</span>
      ${tk.modelName ? `<span>·</span><span class="mono" style="font-size:10px;color:var(--t-3)">${esc(tk.modelName)}</span>` : ''}
      ${tk.result ? `<span>·</span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:180px">${esc(tk.result.slice(0, 80))}</span>` : ''}
      <span style="margin-left:auto;display:flex;gap:6px">
        ${tk.topicId ? `<button class="mini-btn" style="height:20px;font-size:10px" onclick="openTaskTopic('${tk.topicId}')">${t('tasks.openTopic')}</button>` : ''}
        ${tk.status === 'queued' || tk.status === 'running' ? `<button class="mini-btn warn" style="height:20px;font-size:10px" onclick="cancelTask(${tk.id})">${t('tasks.cancel')}</button>` : ''}
      </span></div>
  </div>`).join('') || `<div class="empty" style="padding:14px">${t('empty.tasks')}</div>`;
}
function openTaskTopic(topicId) {
  if (curTopics().find((x) => x.id === topicId)) selectTopic(topicId, { forceHistory: true });
  else toast(t('sidebar.noTopicsShort'), 'warn');
}
function cancelTask(taskId) {
  wsSend({ type: 'task.cancel', sessionId: state.currentSessionId, taskId });
}
function onTaskEvent(msg) {
  const taskTopicId = typeof msg.topicId === 'string'
    ? msg.topicId
    : ((state.tasks[msg.sessionId] || []).find((tk) => tk.id === msg.taskId)?.topicId || null);
  if (msg.sessionId === state.currentSessionId) {
    loadTasks();
    loadKbSuggestions(); // build_state transitions (building -> built)
  }
  if (msg.state === 'done' || msg.state === 'failed' || msg.state === 'canceled') {
    for (const key of Object.keys(state.taskLive || {})) {
      if (state.taskLive[key].taskId === msg.taskId) {
        delete state.taskLive[key];
        delete state.taskLiveBuffered[key];
        unbindTaskPhaseBadge(key);
        if (curTopicId() === key) renderTaskLive(key);
      }
    }
    if (taskTopicId) {
      delete state.taskLive[taskTopicId];
      delete state.taskLiveBuffered[taskTopicId];
      unbindTaskPhaseBadge(taskTopicId);
      invalidateTopicLoad(taskTopicId);
      if (msg.sessionId === state.currentSessionId && curTopicId() === taskTopicId) {
        void loadMessages(taskTopicId);
      }
    }
    if (msg.sessionId === state.currentSessionId) {
      loadTopics(msg.sessionId);
    }
  }
  if (msg.summary) toast(esc(msg.summary), msg.state === 'failed' ? 'error' : undefined);
}

/* ---------------- live task progress (tool calls + streaming text) ---------------- */
function normalizeTaskLiveSegment(seg) {
  if (!seg || typeof seg !== 'object') return null;
  if (seg.type === 'text' && typeof seg.text === 'string') {
    return { type: 'text', text: seg.text, segId: seg.segId || `t:${Math.random().toString(36).slice(2, 8)}` };
  }
  if (seg.type === 'tool' && typeof seg.callId === 'string') {
    return {
      type: 'tool',
      callId: seg.callId,
      tool: seg.tool || '',
      argsSummary: seg.argsSummary || '',
      startedAt: Number(seg.startedAt) || Date.now(),
      ok: seg.ok,
      outputPreview: seg.outputPreview || '',
      durationMs: Number(seg.durationMs) || null,
      inHistory: seg.ok !== undefined,
    };
  }
  return null;
}

const TASK_LIVE_MAX_SEGMENTS = 220;
const TASK_LIVE_MAX_TEXT_CHARS = 24000;

function classHas(el, cls) {
  return new Set(String(el.className || '').split(/\s+/).filter(Boolean)).has(cls);
}
function classAdd(el, cls) {
  const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  set.add(cls);
  el.className = [...set].join(' ');
}
function classRemove(el, cls) {
  const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  set.delete(cls);
  el.className = [...set].join(' ');
}
function classToggle(el, cls, force) {
  const on = force != null ? !!force : !classHas(el, cls);
  if (on) classAdd(el, cls); else classRemove(el, cls);
  return on;
}

function taskLiveToggleToolCard(headEl) {
  const card = headEl && headEl.parentElement;
  if (!card) return;
  const callId = card.dataset ? card.dataset.callid : '';
  const topicId = card.dataset ? card.dataset.topicid : '';
  const open = classToggle(card, 'open');
  if (topicId && callId && state.taskLive[topicId]) {
    if (!state.taskLive[topicId].expandedByCallId) state.taskLive[topicId].expandedByCallId = new Set();
    if (open) state.taskLive[topicId].expandedByCallId.add(callId);
    else state.taskLive[topicId].expandedByCallId.delete(callId);
  }
}
window.taskLiveToggleToolCard = taskLiveToggleToolCard;

function newTaskLiveState(topicId, input) {
  return {
    topicId,
    taskId: input.taskId,
    runId: input.runId,
    attemptId: input.attemptId || 0,
    seq: Number(input.seq) || 0,
    phase: input.phase || null,
    segments: input.segments || [],
    expandedByCallId: new Set(),
    dom: null,
  };
}

function trimTaskLiveSegments(tl) {
  const removableIndex = () => tl.segments.findIndex((seg) => seg.type === 'text' || (seg.type === 'tool' && seg.ok !== undefined));
  while (tl.segments.length > TASK_LIVE_MAX_SEGMENTS) {
    const idx = removableIndex();
    if (idx < 0) break;
    tl.segments.splice(idx, 1);
  }
  let textChars = tl.segments.reduce((sum, seg) => sum + (seg.type === 'text' ? seg.text.length : 0), 0);
  if (textChars <= TASK_LIVE_MAX_TEXT_CHARS) return;
  for (let i = 0; i < tl.segments.length && textChars > TASK_LIVE_MAX_TEXT_CHARS; i++) {
    const seg = tl.segments[i];
    if (seg.type !== 'text') continue;
    const overflow = textChars - TASK_LIVE_MAX_TEXT_CHARS;
    if (seg.text.length <= overflow) {
      textChars -= seg.text.length;
      tl.segments.splice(i, 1);
      i--;
      continue;
    }
    seg.text = seg.text.slice(overflow);
    textChars -= overflow;
    break;
  }
}

function taskLiveVisibleSegment(seg) {
  return !(seg.type === 'tool' && seg.ok !== undefined && seg.inHistory);
}

function buildTaskToolCard(topicId, seg, expanded) {
  const shellCtl = seg.tool === 'shell' && seg.ok === undefined
    ? `<span class="tool-shell-ctl" data-callid="${esc(seg.callId)}" onclick="event.stopPropagation();requestKillShell(this.dataset.callid, this)">${t('tool.kill')}</span><span class="tool-shell-elapsed mono"></span>`
    : '';
  const card = document.createElement('div');
  card.className = `tool${expanded ? ' open' : ''}`;
  if (card.dataset) {
    card.dataset.callid = seg.callId;
    card.dataset.topicid = topicId;
  }
  card.innerHTML = `<button class="tool-head" onclick="taskLiveToggleToolCard(this)">
      <span class="chev">▶</span>
      <span class="tool-ico ${TOOL_CLASS[seg.tool] || 'read'}">${TOOL_ICON[seg.tool] || '⚙'}</span>
      <span class="tool-name">${esc(seg.tool || '')}</span>
      <span class="tool-arg">${esc((seg.argsSummary || '').slice(0, 90))}</span>
      ${shellCtl}
      <span class="tool-dur">${seg.durationMs != null ? `${seg.durationMs}ms` : ''}</span></button>
      <div class="tool-body"><div class="out-slot"></div></div>`;
  const outEl = card.querySelector('.out-slot');
  if (seg.ok !== undefined) {
    if (seg.ok && seg.tool === 'log_for_user') {
      const payload = parseLogForUserPayload(seg.outputPreview || '');
      outEl.innerHTML = payload ? pendingCardHtml(payload) : `<pre>${esc(seg.outputPreview || '')}</pre>`;
    } else {
      outEl.innerHTML = `<pre>${esc(seg.outputPreview || '')}</pre>`;
    }
    if (seg.ok === false) card.querySelector('.tool-name').style.color = 'var(--red)';
  }
  return card;
}

function renderTaskPhase(topicId) {
  const tl = state.taskLive[topicId];
  if (!tl || !tl.dom || !tl.dom.phaseEl) return;
  if (!tl.phase || (tl.phase.kind !== 'thinking' && tl.phase.kind !== 'verifying')) {
    tl.dom.phaseEl.style.display = 'none';
    unbindTaskPhaseBadge(topicId);
    return;
  }
  tl.dom.phaseEl.style.display = '';
  tl.dom.phaseTextEl.textContent = tl.phase.kind === 'verifying' ? t('task.liveVerifying') : t('task.liveThinking');
  bindTaskPhaseBadge(topicId, tl.dom.phaseElapsedEl, tl.phase.kind, tl.phase.startedAt);
}

function syncTaskLiveSnapshot(topicId, live) {
  if (!live || !live.runId) {
    delete state.taskLive[topicId];
    unbindTaskPhaseBadge(topicId);
    return;
  }
  const segments = (Array.isArray(live.segments) ? live.segments : [])
    .map(normalizeTaskLiveSegment)
    .filter(Boolean);
  const old = state.taskLive[topicId];
  const tl = newTaskLiveState(topicId, {
    taskId: live.taskId,
    runId: live.runId,
    attemptId: live.attemptId,
    seq: Number(live.seq) || 0,
    phase: live.phase && typeof live.phase.kind === 'string'
      ? { kind: live.phase.kind, startedAt: Number(live.phase.startedAt) || Date.now() }
      : null,
    segments,
  });
  if (old && old.expandedByCallId) {
    tl.expandedByCallId = old.expandedByCallId;
  }
  trimTaskLiveSegments(tl);
  state.taskLive[topicId] = tl;
}

function flushBufferedTaskLive(topicId) {
  const list = state.taskLiveBuffered[topicId];
  if (!list || !list.length) return;
  delete state.taskLiveBuffered[topicId];
  for (const event of list) applyTaskLiveEvent(event);
}

function queueTaskLiveEvent(msg, kind) {
  const topicId = msg.topicId;
  if (!topicId) return;
  if (state.topicLoading[topicId]) {
    if (!state.taskLiveBuffered[topicId]) state.taskLiveBuffered[topicId] = [];
    state.taskLiveBuffered[topicId].push({ ...msg, __kind: kind });
    return;
  }
  applyTaskLiveEvent({ ...msg, __kind: kind });
}

function applyTaskLiveEvent(event) {
  const topicId = event.topicId;
  if (!topicId) return;
  const kind = event.__kind;
  const runId = event.runId || `task:${event.taskId}`;
  const seq = Number(event.seq) || 0;
  let rebuildNeeded = false;
  let tl = state.taskLive[topicId];
  if (!tl || tl.runId !== runId) {
    if (!tl && seq > 1 && topicId === curTopicId() && !state.topicLoading[topicId]) {
      if (!state.taskLiveBuffered[topicId]) state.taskLiveBuffered[topicId] = [];
      state.taskLiveBuffered[topicId].push(event);
      void loadMessages(topicId);
      return;
    }
    tl = newTaskLiveState(topicId, { taskId: event.taskId, runId, attemptId: event.attemptId || 0, seq: 0, phase: null, segments: [] });
    state.taskLive[topicId] = tl;
  }
  if (seq <= (tl.seq || 0)) return;
  if (tl.seq && seq > tl.seq + 1 && topicId === curTopicId() && !state.topicLoading[topicId]) {
    if (!state.taskLiveBuffered[topicId]) state.taskLiveBuffered[topicId] = [];
    state.taskLiveBuffered[topicId].push(event);
    void loadMessages(topicId);
    return;
  }
  tl.seq = seq;
  const visible = topicId === curTopicId();
  if (kind === 'task.phase') {
    tl.phase = { kind: event.phase || 'thinking', startedAt: Number(event.startedAt) || Date.now() };
    if (visible) renderTaskPhase(topicId);
  } else if (kind === 'task.stream.delta') {
    const text = event.text || '';
    const last = tl.segments[tl.segments.length - 1];
    if (last && last.type === 'text') {
      last.text += text;
      if (visible && tl.dom && tl.dom.textNodeBySegId && tl.dom.textNodeBySegId[last.segId]) {
        tl.dom.textNodeBySegId[last.segId].innerHTML = md(last.text) + '<span class="cursor"></span>';
      } else if (visible) {
        rebuildNeeded = true;
      }
    } else {
      const seg = { type: 'text', text, segId: `t:${Date.now()}:${tl.segments.length}` };
      tl.segments.push(seg);
      if (visible && tl.dom && tl.dom.bodyEl) {
        const node = document.createElement('div');
        node.className = 'task-live-text md';
        node.innerHTML = md(seg.text) + '<span class="cursor"></span>';
        tl.dom.bodyEl.appendChild(node);
        if (!tl.dom.textNodeBySegId) tl.dom.textNodeBySegId = {};
        tl.dom.textNodeBySegId[seg.segId] = node;
      }
    }
  } else if (kind === 'task.tool.start') {
    tl.phase = { kind: 'tool_running', startedAt: Number(event.startedAt) || Date.now() };
    const seg = {
      type: 'tool',
      callId: event.callId,
      tool: event.tool || '',
      argsSummary: event.argsSummary || '',
      startedAt: Number(event.startedAt) || Date.now(),
      ok: undefined,
      outputPreview: '',
      durationMs: null,
      inHistory: false,
    };
    tl.segments.push(seg);
    if (visible) {
      renderTaskPhase(topicId);
      renderTaskLive(topicId, { appendTool: seg });
    }
  } else if (kind === 'task.tool.end') {
    const seg = tl.segments.find((x) => x.type === 'tool' && x.callId === event.callId);
    if (seg) {
      seg.ok = event.ok !== false;
      seg.outputPreview = event.outputPreview || '';
      seg.durationMs = event.durationMs != null ? event.durationMs : null;
      seg.inHistory = false;
      if (visible && tl.dom && tl.dom.toolNodeByCallId && tl.dom.toolNodeByCallId[seg.callId]) {
        const card = tl.dom.toolNodeByCallId[seg.callId];
        const outEl = card.querySelector('.out-slot');
        card.querySelector('.tool-dur').textContent = seg.durationMs != null ? `${seg.durationMs}ms` : '';
        if (seg.ok && seg.tool === 'log_for_user') {
          const payload = parseLogForUserPayload(seg.outputPreview || '');
          outEl.innerHTML = payload ? pendingCardHtml(payload) : `<pre>${esc(seg.outputPreview || '')}</pre>`;
        } else {
          outEl.innerHTML = `<pre>${esc(seg.outputPreview || '')}</pre>`;
        }
        if (seg.ok === false) card.querySelector('.tool-name').style.color = 'var(--red)';
      } else if (visible) {
        rebuildNeeded = true;
      }
    }
    if (!tl.segments.some((x) => x.type === 'tool' && x.ok === undefined)) {
      tl.phase = { kind: 'thinking', startedAt: Date.now() };
      if (visible) renderTaskPhase(topicId);
    }
  }
  const lenBeforeTrim = tl.segments.length;
  trimTaskLiveSegments(tl);
  if (tl.segments.length !== lenBeforeTrim) rebuildNeeded = true;
  if (visible) {
    if (!tl.dom || rebuildNeeded) renderTaskLive(topicId, { rebuild: true });
    scrollStream();
  }
}

function renderTaskLive(topicId, opts = {}) {
  const live = state.taskLive[topicId];
  const current = curTopicId();
  const oldWrap = $('streamInner').querySelector('.task-live');
  if (!live || topicId !== current) {
    if (oldWrap) oldWrap.remove();
    unbindTaskPhaseBadge(topicId);
    return;
  }
  if (!opts.rebuild && opts.appendTool && live.dom && live.dom.bodyEl) {
    const expanded = !!(live.expandedByCallId && live.expandedByCallId.has(opts.appendTool.callId));
    const card = buildTaskToolCard(topicId, opts.appendTool, expanded);
    live.dom.bodyEl.appendChild(card);
    if (!live.dom.toolNodeByCallId) live.dom.toolNodeByCallId = {};
    live.dom.toolNodeByCallId[opts.appendTool.callId] = card;
    if (opts.appendTool.tool === 'shell') {
      bindRunningShellCard(
        opts.appendTool.callId,
        card.querySelector('.tool-shell-ctl'),
        card.querySelector('.tool-shell-elapsed'),
        opts.appendTool.startedAt,
      );
    }
    renderTaskPhase(topicId);
    return;
  }
  const expandedNow = new Set();
  if (oldWrap) {
    oldWrap.querySelectorAll('.tool').forEach((el) => {
      const callId = el.dataset ? el.dataset.callid : '';
      if (callId && classHas(el, 'open')) expandedNow.add(callId);
    });
    oldWrap.remove();
  }
  if (live.expandedByCallId) {
    for (const callId of expandedNow) live.expandedByCallId.add(callId);
  }
  const inner = $('streamInner');
  const empty = inner.querySelector('.empty');
  if (empty) empty.remove();
  const wrap = document.createElement('div');
  wrap.className = 'task-live';
  wrap.innerHTML = `<div class="task-live-head"><span class="pulse-dot"></span><span>${t('task.liveHeader', { id: live.taskId })}</span></div>
      <div class="task-live-body"></div>
      <div class="task-live-thinking" style="display:none"><span class="task-live-phase-text"></span> <span class="task-live-phase-elapsed mono"></span></div>`;
  const bodyEl = wrap.querySelector('.task-live-body');
  const toolNodeByCallId = {};
  const textNodeBySegId = {};
  for (const seg of live.segments) {
    if (!taskLiveVisibleSegment(seg)) continue;
    if (seg.type === 'text') {
      const node = document.createElement('div');
      node.className = 'task-live-text md';
      node.innerHTML = md(seg.text) + '<span class="cursor"></span>';
      bodyEl.appendChild(node);
      textNodeBySegId[seg.segId] = node;
      continue;
    }
    const expanded = !!(live.expandedByCallId && live.expandedByCallId.has(seg.callId));
    const card = buildTaskToolCard(topicId, seg, expanded);
    bodyEl.appendChild(card);
    toolNodeByCallId[seg.callId] = card;
    if (seg.tool === 'shell' && seg.ok === undefined) {
      bindRunningShellCard(
        seg.callId,
        card.querySelector('.tool-shell-ctl'),
        card.querySelector('.tool-shell-elapsed'),
        seg.startedAt,
      );
    }
  }
  live.dom = {
    wrap,
    bodyEl,
    phaseEl: wrap.querySelector('.task-live-thinking'),
    phaseTextEl: wrap.querySelector('.task-live-phase-text'),
    phaseElapsedEl: wrap.querySelector('.task-live-phase-elapsed'),
    toolNodeByCallId,
    textNodeBySegId,
  };
  renderTaskPhase(topicId);
  inner.appendChild(wrap);
  scrollStream();
}

function onTaskPhase(msg) {
  queueTaskLiveEvent(msg, 'task.phase');
}
function onTaskToolStart(msg) {
  queueTaskLiveEvent(msg, 'task.tool.start');
}
function onTaskToolEnd(msg) {
  if (msg.callId) unbindRunningShellCard(msg.callId);
  queueTaskLiveEvent(msg, 'task.tool.end');
}
function onTaskStreamDelta(msg) {
  queueTaskLiveEvent(msg, 'task.stream.delta');
}

/* rules */
async function loadRules() {
  if (!state.currentSessionId) return;
  try {
    const data = await apiQ('/api/rules', { sessionId: state.currentSessionId });
    $('rulesList').innerHTML = (data.files || []).map((f) => `<div class="rule-file">
      <div class="rf-path">⛨ ${esc(f.path)}</div>
      <div class="rf-meta"><span>${t('rules.tokens', { n: f.tokenEstimate })}</span></div>
    </div>`).join('') || `<div class="empty" style="padding:12px">${t('empty.rules')}</div>`;
    $('rulesNote').textContent = `rules.maxTokens ${data.maxTokens}${data.truncatedCount ? ` · truncated ${data.truncatedCount} (≈${data.truncatedTokenEstimate} tok)` : ''}`;
    const w = state.sessions.find((s) => s.id === state.currentSessionId);
    $('rulesSessPath').textContent = `⌘ ${w ? w.name : '—'}`;
    $('rulesSessMeta').innerHTML = `<span>${esc(w?.cwd || '')}</span>`;
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}

/* ---------------- settings ---------------- */
function openSettings(section) {
  $('settingsOverlay').classList.add('open');
  if (section) document.querySelector(`.st-nav-item[data-ssec="${section}"]`)?.click();
  loadKeys(); loadConfigModels(); loadCatalog(); loadConfig(); loadModelsData(); loadMcpConfig();
  applyI18n($('settingsOverlay'));
}
function closeSettings() {
  $('settingsOverlay').classList.remove('open');
  document.querySelectorAll('.msel-pop').forEach((p) => p.classList.remove('open'));
}

/* providers & keys */
let pvFormFor = null;
async function loadKeys() {
  try { state.keysData = await api('/api/keys'); renderProviders(); renderKeyPill(); }
  catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
function renderProviders() {
  const q = ($('pvFilter')?.value || '').toLowerCase();
  const rank = { env: 0, saved: 1, local: 2, missing: 3 };
  const list = (state.keysData || [])
    .filter((p) => !q || p.provider.toLowerCase().includes(q))
    .sort((a, b) => (rank[a.source] ?? 4) - (rank[b.source] ?? 4) || a.provider.localeCompare(b.provider));
  const shown = q ? list : list.slice(0, 40);
  $('pvList').innerHTML = shown.map((p) => {
    const badge = `<span class="key-src ${p.source}">${p.source}${p.source === 'saved' && p.masked ? ' · ' + esc(p.masked) : ''}</span>`;
    const sub = p.source === 'local'
      ? `<span class="pvd-lbl">base URL</span><input class="pvd-url-input" id="pvurl-${p.provider}" value="${esc(p.baseURL || '')}" autocomplete="off"><button class="mini-btn" onclick="pvSaveUrl('${p.provider}')">${t('ws.save')}</button>`
      : `<span class="pvd-url">${esc(p.baseURL || '')}</span>`;
    let acts = '';
    if (p.provider === 'github-copilot') {
      acts = `<button class="mini-btn primary" onclick="copilotLogin()">${t('copilot.login')}</button>`;
    } else if (p.provider === 'chatgpt' || p.provider === 'google') {
      acts = `<button class="mini-btn primary" onclick="oauthLogin('${p.provider}')">${t(p.provider === 'chatgpt' ? 'oauth.loginChatgpt' : 'oauth.loginGoogle')}</button>`;
    } else if (p.source === 'missing') acts = `<button class="mini-btn" onclick="pvKeyForm('${p.provider}')">${t('settings.setKey')}</button>`;
    else if (p.source === 'saved') acts = `<button class="mini-btn" onclick="pvKeyForm('${p.provider}')">${t('keys.add')}</button>`;
    else if (p.source === 'env') acts = `<span class="pvd-env-note">${t('settings.envNote', { env: esc(p.envName || '') })}</span>`;
    else if (p.source === 'local') acts = `<span class="pvd-env-note">${t('settings.localNote')}</span>`;
    const copilotFlowHtml = (p.provider === 'github-copilot' && copilotFlow) ? `
      <div class="pvd-form" style="display:flex;flex-direction:column;gap:6px">
        <div style="font-size:12px">${t('copilot.enterCode')} <b class="mono" style="font-size:16px;letter-spacing:2px">${esc(copilotFlow.userCode)}</b></div>
        <div style="font-size:11px;color:var(--t-3)">${t('copilot.at')} <a href="${esc(copilotFlow.verificationUri)}" target="_blank" style="color:var(--route)">${esc(copilotFlow.verificationUri)}</a> · ${t('copilot.waiting')}</div>
      </div>` : '';
    const oauthFlowHtml = ((p.provider === 'chatgpt' || p.provider === 'google') && oauthFlows[p.provider]) ? `
      <div class="pvd-form" style="display:flex">
        <div style="font-size:11px;color:var(--t-3)">${t('oauth.waiting')}</div>
      </div>` : '';
    const form = (p.source === 'missing' || p.source === 'saved') ? `
      <div class="pvd-form" id="pvf-${p.provider}" style="display:${pvFormFor === p.provider ? 'flex' : 'none'}">
        <input id="pvk-${p.provider}" type="password" placeholder="${t('settings.pasteKeyPh')}" autocomplete="off">
        <input id="pvl-${p.provider}" placeholder="${t('keys.labelPh')}" autocomplete="off" style="max-width:110px">
        <button class="mini-btn primary" onclick="pvSaveKey('${p.provider}')">${t('ws.save')}</button>
        <button class="mini-btn" onclick="pvHideForm()">${t('ws.cancel')}</button>
        <div class="pvd-form-note">${t('settings.formNote', { id: esc(p.provider) })}</div>
      </div>` : '';
    const keyPool = (p.keys && p.keys.length > 0) ? `<div class="key-pool">${p.keys.map((k) => `
      <div class="key-row${k.active ? ' active' : ''}">
        <span class="key-radio" onclick="pvActivateKey('${p.provider}','${k.id}')" title="${t('keys.setActive')}">${k.active ? '●' : '○'}</span>
        <span class="key-label">${esc(k.label)}</span>
        <span class="key-model">${esc(k.lastModel || t('keys.noModel'))}</span>
        <span class="key-masked">${esc(k.masked)}</span>
        <button class="mini-btn warn" style="height:18px;font-size:9px;padding:0 6px" onclick="pvDeleteKey('${p.provider}','${k.id}')">✕</button>
      </div>`).join('')}</div>` : '';
    return `<div class="pvd">
      <div class="pvd-row"><div class="pvd-main"><span class="pvd-name">${esc(p.provider)}</span>${badge}</div><div class="pvd-acts">${acts}</div></div>
      <div class="pvd-sub">${sub}</div>${copilotFlowHtml}${oauthFlowHtml}${keyPool}${form}</div>`;
  }).join('') + (!q && list.length > 40 ? `<div style="font-size:10.5px;color:var(--t-3);font-family:var(--mono);padding:4px">${t('settings.moreProviders', { n: list.length - 40 })}</div>` : '')
    || `<div class="empty" style="padding:14px">${t('settings.noMatch')}</div>`;
}
/* GitHub Copilot OAuth device flow */
let copilotFlow = null;
async function copilotLogin() {
  try {
    const r = await api('/api/providers/github-copilot/device-flow', { method: 'POST' });
    copilotFlow = { ...r, status: 'pending' };
    renderProviders();
    window.open(r.verificationUri, '_blank');
    pollCopilotFlow();
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function pollCopilotFlow() {
  if (!copilotFlow) return;
  const interval = Math.max(3, copilotFlow.interval || 5) * 1000;
  const tick = async () => {
    if (!copilotFlow) return;
    try {
      const r = await api(`/api/providers/github-copilot/device-flow/${copilotFlow.flowId}`);
      if (r.status === 'done') {
        copilotFlow = null;
        await loadKeys();
        renderProviders();
        toast(t('copilot.loginDone'));
        return;
      }
      if (r.status !== 'pending') {
        const st = r.status;
        copilotFlow = null;
        renderProviders();
        toast(t('copilot.loginFailed', { status: st }), 'warn');
        return;
      }
      setTimeout(tick, interval);
    } catch {
      setTimeout(tick, interval);
    }
  };
  setTimeout(tick, interval);
}
/* OAuth PKCE browser flows (ChatGPT / Google Gemini) */
const oauthFlows = {};
async function oauthLogin(providerId) {
  try {
    const r = await api(`/api/providers/${providerId}/oauth-flow`, { method: 'POST' });
    oauthFlows[providerId] = { flowId: r.flowId };
    renderProviders();
    window.open(r.authUrl, '_blank');
    pollOAuthFlow(providerId);
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function pollOAuthFlow(providerId) {
  const flow = oauthFlows[providerId];
  if (!flow) return;
  const tick = async () => {
    if (!oauthFlows[providerId]) return;
    try {
      const r = await api(`/api/providers/${providerId}/oauth-flow/${flow.flowId}`);
      if (r.status === 'done') {
        delete oauthFlows[providerId];
        await loadKeys();
        renderProviders();
        toast(t('oauth.loginDone'));
        return;
      }
      if (r.status !== 'pending') {
        delete oauthFlows[providerId];
        renderProviders();
        toast(t('oauth.loginFailed', { status: esc(r.message || r.status) }), 'warn');
        return;
      }
      setTimeout(tick, 2000);
    } catch {
      setTimeout(tick, 2500);
    }
  };
  setTimeout(tick, 1500);
}
window.oauthLogin = oauthLogin;

window.copilotLogin = copilotLogin;

function pvKeyForm(id) { pvFormFor = id; renderProviders(); setTimeout(() => $(`pvk-${id}`)?.focus(), 30); }
function pvHideForm() { pvFormFor = null; renderProviders(); }
async function pvSaveKey(id) {
  const key = $(`pvk-${id}`).value.trim();
  if (!key) { toast(t('toast.pasteKeyFirst', { id: esc(id) }), 'warn'); return; }
  const label = $(`pvl-${id}`)?.value.trim() || undefined;
  try {
    await api(`/api/providers/${id}/keys`, { method: 'POST', body: { key, label } });
    pvFormFor = null;
    await loadKeys();
    toast(t('toast.keySaved', { id: esc(id), mask: '' }));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function pvActivateKey(providerId, keyId) {
  try {
    const r = await api(`/api/providers/${providerId}/keys/${keyId}/activate`, { method: 'POST' });
    await loadKeys();
    await loadModelsData();
    await loadConfigModels();
    if (r.model) toast(t('keys.switchedWithModel', { key: '', model: esc(r.model) }));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function pvDeleteKey(providerId, keyId) {
  try {
    await api(`/api/providers/${providerId}/keys/${keyId}`, { method: 'DELETE' });
    await loadKeys();
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
window.pvActivateKey = pvActivateKey;
window.pvDeleteKey = pvDeleteKey;
async function pvRemoveKey(id) {
  try {
    await api(`/api/providers/${id}/key`, { method: 'DELETE' });
    await loadKeys();
    toast(t('toast.keyRemoved', { id: esc(id) }));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function pvSaveUrl(id) {
  const baseURL = $(`pvurl-${id}`).value.trim();
  if (!baseURL) return;
  try {
    await api(`/api/providers/${id}`, { method: 'PUT', body: { baseURL } });
    toast(t('toast.baseUrlUpdated', { id: esc(id), base: esc(baseURL) }));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
function pvShowCustom() {
  const f = $('pvCustom');
  f.style.display = f.style.display === 'none' ? 'flex' : 'none';
}
function pvAddCustom() {
  // no POST /api/providers in Pass 1 — honest stub
  toast(t('app.comingSoon'), 'warn');
}

/* models (settings section + ⌘P picker share /api/models) */
async function loadModelsData() {
  try {
    state.modelsData = await api('/api/models');
    /* spec → catalog displayName map (fallback to id when absent or identical) */
    state.modelDisplay = {};
    for (const g of state.modelsData.groups || []) {
      for (const m of g.models) {
        state.modelDisplay[`${g.provider}/${m.model}`] =
          m.displayName && m.displayName !== m.model ? m.displayName : m.model;
      }
    }
    renderModelPill();
    renderQuotaPill(); /* quota chip follows the current provider on model/subscription switch */
    fillSubModelSelect(); /* sub-agent model dropdown sources from /api/models (keyed providers only) */
  } catch { /* keep old */ }
}
function displayOf(m) { return m.displayName && m.displayName !== m.model ? m.displayName : m.model; }
async function loadConfigModels() {
  try { state.configModels = await api('/api/config/models'); renderMselBtn('main'); renderMselBtn('aux'); } catch { }
}
function specOf(g, m) { return `${g.provider}/${m.model}`; }
function renderMselBtn(which) {
  const cm = state.configModels || {};
  const el = which === 'main' ? $('selMainBtn') : $('selAuxBtn');
  if (which === 'main') {
    el.innerHTML = `<span class="mono">${esc(cm.main || '—')}</span><span class="caret">▾</span>`;
  } else {
    const same = !cm.aux || cm.aux === cm.main;
    el.innerHTML = same
      ? `<span class="mono" style="color:var(--t-2)">${t('settings.sameAsMain')}</span><span class="mono" style="color:var(--t-3)">(${esc(cm.main || '')})</span><span class="caret">▾</span>`
      : `<span class="mono">${esc(cm.aux)}</span><span class="caret">▾</span>`;
  }
}
function toggleMsel(which) {
  const pop = $(which + 'SelPop');
  const willOpen = !pop.classList.contains('open');
  document.querySelectorAll('.msel-pop').forEach((p) => p.classList.remove('open'));
  if (willOpen) {
    pop.classList.add('open');
    const inp = pop.querySelector('input'); inp.value = '';
    renderMselList(which, '');
    setTimeout(() => inp.focus(), 30);
  }
}
function renderMselList(which, filter) {
  const q = (filter || '').toLowerCase();
  const cm = state.configModels || {};
  const groups = state.modelsData?.groups || [];
  const cur = which === 'main' ? cm.main : (cm.aux && cm.aux !== cm.main ? cm.aux : null);
  let html = '';
  if (which === 'aux') {
    html += `<div class="mp-model ${!cur ? 'current' : ''}" onclick="pickMsel('aux',null)">
      <span class="check">${!cur ? '✓' : ''}</span><span class="m-id">${t('settings.sameAsMain')}</span><span class="m-info">${t('settings.default')}</span></div>`;
  }
  for (const g of groups) {
    const models = g.models.filter((m) => !q || m.model.toLowerCase().includes(q) || (m.displayName || '').toLowerCase().includes(q) || g.provider.includes(q));
    if (!models.length) continue;
    html += `<div class="mp-pname" style="padding:7px 9px 3px">${esc(g.provider)} <span class="key-src ${esc(g.keyStatus)}">${esc(g.keyStatus)}</span></div>`;
    for (const m of models) {
      const spec = specOf(g, m);
      html += `<div class="mp-model ${cur === spec ? 'current' : ''}" onclick="pickMsel('${which}','${esc(spec)}')">
        <span class="check">${cur === spec ? '✓' : ''}</span><span class="m-id">${esc(displayOf(m))}<span class="m-spec">${esc(spec)}</span></span>
        <span class="m-info">${m.contextWindow ? Math.round(m.contextWindow / 1024) + 'k' : ''}${m.local ? ' · local' : ''}</span></div>`;
    }
  }
  $(which + 'SelList').innerHTML = html || `<div style="padding:14px;text-align:center;color:var(--t-3);font-size:11px">${t('settings.noMatch')}</div>`;
}
async function pickMsel(which, spec) {
  document.querySelectorAll('.msel-pop').forEach((x) => x.classList.remove('open'));
  try {
    const body = which === 'main' ? { main: spec } : { aux: spec };
    const r = await api('/api/config/models', { method: 'PUT', body });
    state.configModels = { main: r.main, aux: r.aux };
    renderMselBtn('main'); renderMselBtn('aux');
    renderModelPill();
    if (r.note) toast(esc(r.note), 'warn');
    else toast(which === 'main' ? t('toast.mselMain', { p: esc(spec.split('/')[0]), m: esc(spec.split('/').slice(1).join('/')) }) : (spec ? t('toast.mselAux', { p: esc(spec.split('/')[0]), m: esc(spec.split('/').slice(1).join('/')) }) : t('toast.mselAuxSame')));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}

/* catalog */
async function loadCatalog() {
  try {
    const c = await api('/api/catalog/status');
    $('catEnabled').textContent = c.enabled ? 'enabled' : 'disabled';
    $('catEnabled').className = 'key-src ' + (c.enabled ? 'saved' : 'missing');
    $('catMeta').textContent = t('settings.catalogLine', {
      providers: c.providers,
      time: c.fetchedAt ? new Date(c.fetchedAt).toLocaleString() : t('settings.neverFetched'),
    });
  } catch { }
}
async function refreshCatalog() {
  const btn = $('catBtn');
  btn.disabled = true; btn.textContent = t('settings.refreshing');
  try {
    const r = await api('/api/catalog/refresh', { method: 'POST' });
    toast(esc(r.message || t('toast.catRefreshed')));
    await loadCatalog();
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
  btn.disabled = false; btn.textContent = t('settings.refresh');
}

/* ---------------- MCP servers status ---------------- */
async function loadMcpStatus() {
  try {
    const r = await api('/api/mcp');
    state.mcpServers = r.servers || [];
  } catch { state.mcpServers = []; }
  renderMcpPill();
  const pop = $('mcpPop');
  if (pop && pop.style.display !== 'none') renderMcpList();
}
function renderMcpPill() {
  const servers = state.mcpServers || [];
  const pill = $('mcpPill');
  if (!pill) return;
  if (!servers.length) { pill.style.display = 'none'; const pop = $('mcpPop'); if (pop) pop.style.display = 'none'; return; }
  pill.style.display = 'inline-flex';
  const okCount = servers.filter((s) => s.status === 'connected').length;
  const anyConnecting = servers.some((s) => s.status === 'connecting');
  // A connected auto-enforcing server with NO attached project is a dead
  // enforcement gate — never let it look green (the old "always green while
  // the editor is disconnected" trap).
  const unattachedAuto = servers.some((s) => s.status === 'connected' && s.autoEnforce && !s.attachedProject);
  const allOk = okCount === servers.length && !unattachedAuto;
  pill.className = 'conn-pill ' + (allOk ? 'ok' : 'warn');
  const dot = $('mcpDot');
  dot.className = 'dot ' + (allOk ? 'green' : 'amber');
  dot.style.display = anyConnecting ? 'none' : 'inline-block';
  $('mcpSpin').style.display = anyConnecting ? 'inline-block' : 'none';
  $('mcpPillText').textContent = allOk ? `MCP ${servers.length}` : unattachedAuto && okCount === servers.length ? `MCP ${servers.length} ⚠` : `MCP ${okCount}/${servers.length}`;
}
function renderMcpList() {
  const servers = state.mcpServers || [];
  const list = $('mcpList');
  if (!servers.length) { list.innerHTML = `<div class="mcp-empty">${t('mcp.empty')}</div>`; return; }
  list.innerHTML = servers.map((s) => {
    const dot = s.status === 'connected'
      ? '<span class="dot green"></span>'
      : s.status === 'connecting'
        ? '<span class="spin" style="animation:connspin 1s linear infinite;display:inline-block">◌</span>'
        : '<span class="dot amber"></span>';
    const meta = s.status === 'connected'
      ? `${s.transport} · ${t('mcp.tools', { n: s.toolCount })}`
      : s.status === 'connecting' ? t('mcp.connecting') : t('mcp.error');
    const attachNote = s.status === 'connected' && s.autoEnforce
      ? (s.attachedProject
        ? `<div style="color:var(--t-3);font-size:11px">⌂ ${esc(s.attachedProject)}</div>`
        : `<div style="color:var(--amber);font-size:11px">⚠ ${t('mcp.noProject')}</div>`)
      : '';
    return `<div class="mcp-row">${dot}
      <div class="mcp-body">
        <div><span class="mcp-name">${esc(s.name)}</span> <span class="mcp-meta">${esc(meta)}</span>
        ${s.status === 'error' ? `<button class="mini-btn" style="float:right" onclick="mcpReconnect('${esc(s.name)}')">${t('mcp.reconnect')}</button>` : ''}</div>
        ${s.error ? `<div class="mcp-err">${esc(s.error)}</div>` : ''}
        ${attachNote}
      </div>
    </div>`;
  }).join('');
}
async function mcpReconnect(name) {
  try {
    const r = await api('/api/mcp/reconnect', { method: 'POST', body: name ? { name } : {} });
    state.mcpServers = r.servers || [];
    renderMcpPill();
    renderMcpList();
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
window.mcpReconnect = mcpReconnect;

/* ---------------- sub-agent model list (settings → models) ---------------- */
async function loadSubModels() {
  try {
    const r = await api('/api/config/tasks-models');
    state.subModels = r.models || [];
    state.subModelsResolved = r.resolved || [];
  } catch { state.subModels = []; state.subModelsResolved = []; }
  renderSubModels();
  fillSubModelSelect();
}
function renderSubModels() {
  const list = $('subModelList');
  if (!list) return;
  const rows = (state.subModelsResolved || []).map((m, i) => `<div class="subm-row"${m.source === 'auto' ? ' style="opacity:.7"' : ''}>
    <span class="spec">${esc(m.spec)}</span><span class="hint" title="${esc(m.label)}">${esc(m.label)}</span>
    ${m.source === 'auto'
      ? `<span class="mono" style="font-size:10px;color:var(--t-3)">auto</span>`
      : `<button class="mini-btn" style="height:20px;font-size:10px" onclick="subModelRemove(${i})">✕</button>`}
  </div>`);
  list.innerHTML = rows.join('') || `<div class="empty" style="padding:8px">${t('settings.subModelsEmpty')}</div>`;
}
function fillSubModelSelect() {
  const sel = $('subModelSelect');
  if (!sel) return;
  const groups = state.modelsData?.groups || [];
  const existing = new Set((state.subModels || []).map((m) => `${m.provider}/${m.model}`));
  const opts = [];
  for (const g of groups) {
    for (const m of g.models) {
      const spec = `${g.provider}/${m.model}`;
      if (!existing.has(spec)) opts.push(`<option value="${esc(spec)}">${esc(spec)}</option>`);
    }
  }
  sel.innerHTML = opts.join('') || `<option value="">${t('settings.subModelsNone')}</option>`;
}
async function saveSubModels(models) {
  const r = await api('/api/config/tasks-models', { method: 'PUT', body: { models } });
  state.subModels = r.models || [];
  state.subModelsResolved = r.resolved || [];
  renderSubModels();
  fillSubModelSelect();
}
async function subModelRemove(i) {
  const models = (state.subModels || []).filter((_, idx) => idx !== i);
  try { await saveSubModels(models); } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
window.subModelRemove = subModelRemove;

/* ---------------- MCP server config (settings, hot-reload) ---------------- */
function splitCommandLine(input) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}
async function loadMcpConfig() {
  try {
    const r = await api('/api/config/mcp');
    state.mcpConfig = r.servers || [];
    state.mcpServers = r.states || state.mcpServers;
  } catch { state.mcpConfig = []; }
  renderMcpServerList();
  renderMcpPill();
}
function renderMcpServerList() {
  const list = $('mcpServerList');
  if (!list) return;
  const states = new Map((state.mcpServers || []).map((s) => [s.name, s]));
  const rows = (state.mcpConfig || []).map((s) => {
    const st = states.get(s.name);
    const dot = !st ? '<span class="dot amber"></span>'
      : st.status === 'connected' ? '<span class="dot green"></span>'
      : st.status === 'connecting' ? '<span class="spin" style="animation:connspin 1s linear infinite;display:inline-block">◌</span>'
      : '<span class="dot amber"></span>';
    const target = s.url || (Array.isArray(s.command) ? s.command.join(' ') : '');
    const statusText = s.enabled === false ? t('settings.mcpDisabled')
      : st ? (st.status === 'connected' ? t('mcp.tools', { n: st.toolCount }) : st.status) : '';
    return `<div class="subm-row">
      ${dot}
      <span class="spec">${esc(s.name)}</span>
      <span class="hint" title="${esc(target)}">${esc(target)}${statusText ? ' · ' + esc(statusText) : ''}</span>
      <label style="display:flex;align-items:center;gap:3px;font-size:10px;color:var(--t-3);cursor:pointer">
        <input type="checkbox" ${s.enabled === false ? '' : 'checked'} onchange="mcpToggleEnabled('${esc(s.name)}', this.checked)"> on
      </label>
      <button class="mini-btn" style="height:20px;font-size:10px" onclick="mcpRemoveServer('${esc(s.name)}')">✕</button>
    </div>`;
  });
  list.innerHTML = rows.join('') || `<div class="empty" style="padding:8px">${t('settings.mcpEmpty')}</div>`;
}
async function saveMcpServers(servers) {
  const r = await api('/api/config/mcp', { method: 'PUT', body: { servers } });
  state.mcpConfig = r.servers || [];
  state.mcpServers = r.states || [];
  renderMcpServerList();
  renderMcpPill();
  const pop = $('mcpPop');
  if (pop && pop.style.display !== 'none') renderMcpList();
}
async function mcpToggleEnabled(name, enabled) {
  const servers = (state.mcpConfig || []).map((s) => s.name === name ? { ...s, enabled } : s);
  try { await saveMcpServers(servers); } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function mcpRemoveServer(name) {
  const servers = (state.mcpConfig || []).filter((s) => s.name !== name);
  try { await saveMcpServers(servers); toast(t('settings.mcpRemoved', { name: esc(name) })); } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
window.mcpToggleEnabled = mcpToggleEnabled;
window.mcpRemoveServer = mcpRemoveServer;

/* ---------------- provider quotas ---------------- */
async function loadQuotas(force) {
  try {
    const r = await api('/api/quotas' + (force ? '?refresh=1' : ''));
    state.quotas = r.quotas || [];
  } catch { state.quotas = state.quotas || []; }
  renderQuotaPill();
  const pop = $('quotaPop');
  if (pop && pop.style.display !== 'none') renderQuotaList();
}
function currentProviderQuota() {
  const main = state.modelsData?.main || '';
  const provider = main.split('/')[0];
  return (state.quotas || []).find((q) => q.provider === provider) || null;
}
function renderQuotaPill() {
  const pill = $('quotaPill');
  if (!pill) return;
  const quotas = state.quotas || [];
  if (!quotas.length) { pill.style.display = 'none'; const pop = $('quotaPop'); if (pop) pop.style.display = 'none'; return; }
  const cur = currentProviderQuota() || quotas[0];
  pill.style.display = 'inline-flex';
  pill.className = 'conn-pill ' + (cur.low ? 'warn' : 'ok');
  $('quotaPillText').textContent = `⚡ ${cur.label}`;
}
function renderQuotaList() {
  const quotas = state.quotas || [];
  const cur = currentProviderQuota();
  $('quotaList').innerHTML = quotas.map((q) => `<div class="mcp-row">
    <span class="dot ${q.low ? 'amber' : 'green'}" style="margin-top:5px"></span>
    <div class="mcp-body">
      <div><span class="mcp-name">${esc(q.provider)}</span>${cur && q.provider === cur.provider ? ` <span class="mcp-meta">${t('quota.current')}</span>` : ''}</div>
      ${(q.detail || []).map((d) => `<div class="mcp-meta">${esc(d)}</div>`).join('')}
    </div>
  </div>`).join('') || `<div class="mcp-empty">${t('quota.empty')}</div>`;
}
window.loadQuotas = loadQuotas;

/* general: config readonly */
async function loadConfig() {
  try {
    const c = await api('/api/config');
    const pick = (obj, path) => path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
    state.rememberToken = pick(c, 'web.rememberToken') === true;
    const rememberTokenChk = $('rememberTokenChk');
    if (rememberTokenChk && document.activeElement !== rememberTokenChk) rememberTokenChk.checked = state.rememberToken;
    const rows = [
      ['embedding.backend', pick(c, 'embedding.backend')],
      ['router.mode', pick(c, 'router.mode')],
      ['search.backend', pick(c, 'search.backend')],
      ['search.proxyURL', pick(c, 'search.proxyURL')],
      ['memory.compaction.enabled', pick(c, 'memory.compaction.enabled')],
      ['tasks.maxConcurrent', pick(c, 'tasks.maxConcurrent')],
      ['tools.maxOutputChars', pick(c, 'tools.maxOutputChars')],
      ['web.port', pick(c, 'web.port')],
    ];
    $('genList').innerHTML = rows.map(([k, v]) => `<div><span>${k}</span><b>${esc(v === undefined || v === null ? '—' : String(v))}</b></div>`).join('');
    const proxyInput = $('proxyUrlInput');
    if (proxyInput && document.activeElement !== proxyInput) proxyInput.value = pick(c, 'search.proxyURL') || '';
    const autoChk = $('proxyAutoChk');
    if (autoChk) autoChk.checked = pick(c, 'search.proxyAutoDetect') !== false;
    const crossWsChk = $('crossWsChk');
    if (crossWsChk && document.activeElement !== crossWsChk) crossWsChk.checked = pick(c, 'memory.crossWorkspace') === true;
    const taskWriteChk = $('taskWriteChk');
    if (taskWriteChk && document.activeElement !== taskWriteChk) taskWriteChk.checked = pick(c, 'tasks.allowWrite') === true;
    const taskMaxConcurrentInput = $('taskMaxConcurrentInput');
    if (taskMaxConcurrentInput && document.activeElement !== taskMaxConcurrentInput) taskMaxConcurrentInput.value = pick(c, 'tasks.maxConcurrent') ?? 1;
    const taskLivenessInput = $('taskLivenessInput');
    if (taskLivenessInput && document.activeElement !== taskLivenessInput) taskLivenessInput.value = pick(c, 'tasks.livenessTimeoutSeconds') ?? 300;
    const autoApproveChk = $('autoApproveChk');
    if (autoApproveChk && document.activeElement !== autoApproveChk) autoApproveChk.checked = pick(c, 'tools.autoApproveAll') !== false;
    const subModelAutoChk = $('subModelAutoChk');
    if (subModelAutoChk && document.activeElement !== subModelAutoChk) subModelAutoChk.checked = pick(c, 'tasks.modelsAuto') === true;
    const streakWarnInput = $('streakWarnInput');
    if (streakWarnInput && document.activeElement !== streakWarnInput) streakWarnInput.value = pick(c, 'agent.streakWarn') ?? 3;
    const streakBlockInput = $('streakBlockInput');
    if (streakBlockInput && document.activeElement !== streakBlockInput) streakBlockInput.value = pick(c, 'agent.streakBlock') ?? 5;
    const maxStepsInput = $('maxStepsInput');
    if (maxStepsInput && document.activeElement !== maxStepsInput) maxStepsInput.value = pick(c, 'agent.maxSteps') ?? 200;
    const proxyStatus = $('proxyStatus');
    if (proxyStatus) {
      const effective = pick(c, 'search.proxyURL');
      proxyStatus.textContent = effective
        ? t('proxy.statusOn', { proxy: effective })
        : t('proxy.statusOff');
    }
  } catch { }
  loadDataDir();
}
async function saveProxy() {
  const proxyURL = $('proxyUrlInput').value.trim();
  const proxyAutoDetect = $('proxyAutoChk').checked;
  try {
    const r = await api('/api/config/search', { method: 'PUT', body: { proxyURL: proxyURL || null, proxyAutoDetect } });
    toast(r.rebuildError
      ? t('toast.proxySavedRebuildFail', { err: esc(r.rebuildError) })
      : t('toast.proxySaved', { proxy: esc(r.proxyURL || t('proxy.off')) }), r.rebuildError ? 'warn' : undefined);
    loadConfig();
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function testProxy() {
  const proxyURL = $('proxyUrlInput').value.trim();
  const out = $('proxyTestResult');
  out.textContent = t('proxy.testing');
  out.style.color = 'var(--t-3)';
  try {
    const r = await api('/api/config/search/test', { method: 'POST', body: { proxyURL } });
    if (r.ok) {
      out.textContent = t('proxy.testOk', { status: r.status, ms: r.latencyMs, proxy: r.proxy || t('proxy.direct') });
      out.style.color = 'var(--green)';
    } else {
      out.textContent = t('proxy.testFail', { err: r.error || `HTTP ${r.status}` });
      out.style.color = 'var(--red)';
    }
  } catch (e) {
    out.textContent = t('proxy.testFail', { err: e.message });
    out.style.color = 'var(--red)';
  }
}

/* ---------------- general: data directory ---------------- */
/* Small purpose-built confirm overlay (three-way choices don't fit native
   confirm). Resolves with the chosen button value, or null on any cancel
   path (Cancel button, backdrop click, Escape). */
let ddResolve = null;
function ddConfirm({ title, body, buttons }) {
  return new Promise((resolve) => {
    ddResolve = resolve;
    $('ddTitle').textContent = title;
    $('ddBody').innerHTML = body;
    $('ddFoot').innerHTML = buttons.map((b, i) =>
      `<button class="ap-btn ${b.kind || ''}" data-dd="${i}">${esc(b.label)}</button>`).join('');
    $('ddFoot').querySelectorAll('button').forEach((btn) =>
      btn.addEventListener('click', () => ddFinish(buttons[Number(btn.dataset.dd)].value)));
    $('ddOverlay').classList.add('open');
  });
}
function ddFinish(value) {
  $('ddOverlay').classList.remove('open');
  const r = ddResolve;
  ddResolve = null;
  if (r) r(value ?? null);
}

async function loadDataDir() {
  try {
    const r = await api('/api/config/data-dir');
    state.dataDir = r || null;
    // don't clobber a path the user is actively typing
    const input = $('dataDirInput');
    if (input && document.activeElement !== input) input.value = r?.dataDir || '';
    renderDataDirStatus();
  } catch { }
}
function renderDataDirStatus() {
  const r = state.dataDir;
  const status = $('dataDirStatus');
  const pend = $('dataDirPending');
  const err = $('dataDirError');
  if (!status) return;
  if (!r) {
    status.textContent = '';
    if (pend) pend.style.display = 'none';
    if (err) err.style.display = 'none';
    return;
  }
  status.innerHTML = esc(t('settings.dataDirCurrent', { path: r.dataDir || '—' }))
    + (r.configuredDataDir ? '' : ` ${esc(t('settings.dataDirDefault'))}`);
  if (err) {
    if (!r.lastError || !r.lastError.error) {
      err.style.display = 'none';
      err.innerHTML = '';
    } else {
      err.style.display = '';
      err.innerHTML = `${t('settings.dataDirLastError', {
        when: esc(r.lastError.failedAt || ''),
        error: esc(r.lastError.error || ''),
      })} <button class="mini-btn" onclick="ddAcknowledgeError()">${esc(t('settings.dataDirClearError'))}</button>`;
    }
  }
  if (!pend) return;
  if (!r.pending) { pend.style.display = 'none'; pend.innerHTML = ''; return; }
  const actKey = {
    migrate: 'settings.dataDirActMigrate',
    'use-target': 'settings.dataDirActUseTarget',
    replace: 'settings.dataDirActReplace',
  }[r.pending.action] || 'settings.dataDirActUseTarget';
  const canRestart = !!(window.iaDesktop && typeof window.iaDesktop.restart === 'function');
  pend.style.display = '';
  pend.innerHTML = `${t('settings.dataDirPending', { path: esc(r.pending.target), action: esc(t(actKey)) })}
    <div style="display:flex;gap:6px;align-items:center;margin-top:6px;flex-wrap:wrap">
      ${canRestart
        ? `<button class="mini-btn primary" onclick="ddRestartNow()">${esc(t('settings.dataDirRestartNow'))}</button>`
        : `<span>${esc(t('settings.dataDirManualRestart'))}</span>`}
      <button class="mini-btn" onclick="ddCancelPending()">${esc(t('settings.dataDirCancelPending'))}</button>
    </div>`;
}
async function saveDataDir() {
  const target = $('dataDirInput').value.trim();
  if (!target) { toast(t('settings.dataDirRequired'), 'warn'); return; }
  let insp;
  try {
    insp = await api('/api/config/data-dir/inspect', { method: 'POST', body: { target } });
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); return; }
  if (insp.samePath) {
    toast(t(state.dataDir?.pending ? 'settings.dataDirPendingExists' : 'settings.dataDirSame'), 'warn');
    return;
  }
  let action;
  if (!insp.targetHasData) {
    if (insp.sourceHasData) {
      const choice = await ddConfirm({
        title: t('dd.migrateTitle'),
        body: t('dd.migrateBody', { target: esc(insp.target), source: esc(insp.source) }),
        buttons: [
          { label: t('dd.migrateYes'), value: 'migrate', kind: 'yes' },
          { label: t('dd.migrateNo'), value: 'use-target' },
          { label: t('dd.cancel'), value: null },
        ],
      });
      if (!choice) return;
      action = choice;
    } else {
      action = 'use-target'; // source is empty too — nothing to migrate
    }
  } else {
    const choice = await ddConfirm({
      title: t('dd.replaceTitle'),
      body: t('dd.replaceBody', { target: esc(insp.target), source: esc(insp.source) }),
      buttons: [
        { label: t('dd.useExisting'), value: 'use-target' },
        { label: t('dd.replace'), value: 'replace', kind: 'yes' },
        { label: t('dd.cancel'), value: null },
      ],
    });
    if (!choice) return;
    action = choice;
  }
  try {
    const r = await api('/api/config/data-dir', { method: 'PUT', body: { target, action } });
    state.dataDir = { ...(state.dataDir || {}), pending: r.pending || { target, action } };
    renderDataDirStatus();
    toast(t('settings.dataDirScheduled'), 'warn');
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
async function ddRestartNow() {
  if (!window.iaDesktop || typeof window.iaDesktop.restart !== 'function') return;
  if (!confirm(t('settings.dataDirRestartConfirm'))) return; // never auto-restart
  try { await window.iaDesktop.restart(); }
  catch (e) { toast(t('app.restFailed', { msg: esc(e.message || String(e)) }), 'error'); }
}
async function ddCancelPending() {
  try {
    await api('/api/config/data-dir', { method: 'DELETE' });
    toast(t('settings.dataDirCancelled'));
    loadDataDir();
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
window.ddRestartNow = ddRestartNow;
window.ddCancelPending = ddCancelPending;
async function ddAcknowledgeError() {
  try {
    await api('/api/config/data-dir/error', { method: 'DELETE' });
    loadDataDir();
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}
window.ddAcknowledgeError = ddAcknowledgeError;

/* config.changed broadcast */
function onConfigChanged(keys) {
  for (const k of keys) {
    if (k === 'routerMode') { /* hello carries it; re-read via config */ api('/api/config').then((c) => { state.routerMode = c?.router?.mode || state.routerMode; renderRouterSeg(); }).catch(() => { }); }
    if (k === 'keys' || k === 'providers') { loadKeys(); loadModelsData(); loadQuotas(true); /* active key changed → refetch quotas (server cache is key-fingerprinted) */ }
    if (k === 'models' || k === 'mainModel') { loadConfigModels(); loadModelsData(); }
    if (k === 'tasksModels') loadSubModels();
    if (k === 'catalog') loadCatalog();
    if (k === 'search') loadConfig();
    if (k === 'dataDir') loadDataDir();
  }
}

/* ---------------- ⌘P model picker ---------------- */
function openModelPicker() {
  $('modelOverlay').classList.add('open');
  $('modelInput').value = '';
  renderModelPicker('');
  setTimeout(() => $('modelInput').focus(), 30);
}
function closeModelPicker() { $('modelOverlay').classList.remove('open'); }
function renderModelPicker(filter) {
  const q = filter.toLowerCase();
  const main = state.modelsData?.main;
  const groups = state.modelsData?.groups || [];
  let html = '';
  /* D2: pinned current-model block — main's provider may be absent from groups
     (keyless providers don't enter groups), so resolve key status via groups → /api/keys → missing */
  if (main) {
    const prov = main.split('/')[0];
    const g = groups.find((x) => x.provider === prov);
    const keyStatus = g ? g.keyStatus
      : (state.keysData?.find((k) => k.provider === prov)?.source || 'missing');
    const modelId = main.split('/').slice(1).join('/');
    const dn = (state.modelDisplay && state.modelDisplay[main]) || modelId;
    html += `<div class="mp-provider"><div class="mp-pname">${t('models.currentModel')}</div>
      <div class="mp-model current">
        <span class="check">✓</span><span class="m-id">${esc(dn)}<span class="m-spec">${esc(main)}</span></span>
        <span class="m-info"><span class="key-src ${esc(keyStatus)}">${esc(keyStatus)}</span></span>
      </div></div>`;
  }
  for (const g of groups) {
    const models = g.models.filter((m) => !q || m.model.toLowerCase().includes(q) || (m.displayName || '').toLowerCase().includes(q) || g.provider.includes(q));
    if (!models.length) continue;
    html += `<div class="mp-provider"><div class="mp-pname">${esc(g.provider)} <span class="key-src ${esc(g.keyStatus)}">${esc(g.keyStatus)}</span>
      ${g.keyStatus === 'missing' ? `<span style="margin-left:auto;font-size:10px;color:var(--acc);cursor:pointer" onclick="event.stopPropagation();closeModelPicker();openSettings('providers')">/login</span>` : ''}</div>
      ${models.map((m) => { const spec = specOf(g, m); const cur = spec === main; return `
        <div class="mp-model ${cur ? 'current' : ''}" onclick="pickModel('${esc(spec)}')">
          <span class="check">${cur ? '✓' : ''}</span><span class="m-id">${esc(displayOf(m))}<span class="m-spec">${esc(spec)}</span></span>
          <span class="m-info">${m.contextWindow ? Math.round(m.contextWindow / 1024) + 'k' : ''}${m.local ? ' · local' : ''}${cur ? ' · ' + t('models.current') : ''}</span>
        </div>`; }).join('')}</div>`;
  }
  $('modelList').innerHTML = html || `<div style="padding:22px;text-align:center;color:var(--t-3);font-size:12px">${t('mp.noMatch')}</div>`;
}
async function pickModel(spec) {
  closeModelPicker();
  try {
    const r = await api('/api/model/switch', { method: 'POST', body: { spec } });
    await loadModelsData();
    await loadConfigModels();
    toast(esc(r.message || t('toast.modelSwitched', { spec: esc(spec) })));
  } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
}

/* ---------------- ⌘K command palette ---------------- */
const COMMANDS = [
  { g: 'g.topics', items: [
    ['/topics', 'c.topics', 'topics.focus'],
    ['/topic <id|title>', 'c.topic', 'topics.focus'],
    ['/new [title]', 'c.new', 'topics.new'],
    ['/rename <title>', 'c.rename', 'topics.rename'],
    ['/wrong <id|new>', 'c.wrong', 'route.wrong', 'auto'],
    ['/stats', 'c.stats', 'route.stats', 'auto'],
    ['/debug route', 'c.debugRoute', 'stub'],
  ] },
  { g: 'g.session', items: [
    ['/session', 'c.session', 'ws.open'],
    ['/session list', 'c.sessionList', 'ws.open'],
    ['/session new <path> [title]', 'c.sessionNew', 'ws.new'],
    ['/session switch <n|id>', 'c.sessionSwitch', 'ws.open'],
    ['/session rename <title>', 'c.sessionRename', 'ws.rename'],
    ['/exit', 'c.exit', 'stub'],
  ] },
  { g: 'g.memory', items: [
    ['/memory [query]', 'c.memory', 'pane.memory'],
    ['/memory confirm <id>', 'c.memConfirm', 'pane.memory'],
    ['/memory forget <id>', 'c.memForget', 'pane.memory'],
    ['/memory reindex', 'c.memReindex', 'stub'],
    ['/decide [id]', 'c.decide', 'pane.memory'],
    ['/debug memory', 'c.debugMemory', 'stub'],
  ] },
  { g: 'g.kb', items: [
    ['/kb', 'c.kb', 'pane.kb'],
    ['/kb domain add <name> <url>…', 'c.kbDomainAdd', 'stub'],
    ['/kb ingest <path> [domain]', 'c.kbIngest', 'stub'],
    ['/kb add <url> [domain]', 'c.kbAdd', 'stub'],
    ['/kb outline <domain> <url>', 'c.kbOutline', 'stub'],
    ['/kb pin <id>', 'c.kbPin', 'stub'],
    ['/kb forget <id>', 'c.kbForget', 'stub'],
    ['/kb status <id> ok|needs_review', 'c.kbStatus', 'stub'],
  ] },
  { g: 'g.tasks', items: [
    ['/task <prompt>', 'c.task', 'stub'],
    ['/tasks', 'c.tasks', 'pane.tasks'],
    ['/task show <id>', 'c.taskShow', 'pane.tasks'],
    ['/task cancel <id>', 'c.taskCancel', 'pane.tasks'],
  ] },
  { g: 'g.model', items: [
    ['/settings', 'c.settings', 'settings.open'],
    ['/model', 'c.model', 'model.open'],
    ['/model <filter>', 'c.modelFilter', 'model.open'],
    ['/model <provider>/<model>', 'c.modelDirect', 'model.open'],
    ['/model refresh', 'c.modelRefresh', 'model.refresh'],
    ['/login [provider]', 'c.login', 'settings.providers'],
    ['/logout <provider>', 'c.logout', 'settings.providers'],
    ['/keys', 'c.keys', 'settings.providers'],
  ] },
  { g: 'g.context', items: [
    ['/todo', 'c.todo', 'pane.todos'],
    ['/compact', 'c.compact', 'topic.compact'],
    ['/undo', 'c.undo', 'stub'],
    ['/rules', 'c.rules', 'pane.rules'],
    ['/rules reload', 'c.rulesReload', 'rules.reload'],
    ['/debug context', 'c.debugContext', 'stub'],
    ['/debug check', 'c.debugCheck', 'stub'],
    ['/help', 'c.help', 'help'],
  ] },
];
function runCommandAction(action) {
  closePalette();
  switch (action) {
    case 'topics.focus': $('topicFilter').focus(); return;
    case 'topics.new': createTopic(); return;
    case 'topics.rename': startRenameTopic(); return;
    case 'route.wrong': {
      const last = state.lastRouteDecision[state.currentSessionId];
      if (!last) { toast(t('chat.noRouteYet'), 'warn'); return; }
      openRouteFix(last.routeDecisionId, $('wrongRouteBtn'));
      return;
    }
    case 'route.stats': showStats(); return;
    case 'ws.open': toggleWsPop(); return;
    case 'ws.new': $('wsPop').classList.add('open'); wsShowForm('new'); return;
    case 'ws.rename': $('wsPop').classList.add('open'); wsShowForm('rename'); return;
    case 'pane.memory': switchPane('memory'); return;
    case 'pane.kb': switchPane('kb'); return;
    case 'pane.todos': switchPane('todos'); return;
    case 'pane.tasks': switchPane('tasks'); return;
    case 'pane.rules': switchPane('rules'); return;
    case 'settings.open': openSettings(); return;
    case 'settings.providers': openSettings('providers'); return;
    case 'model.open': openModelPicker(); return;
    case 'model.refresh': refreshCatalog(); return;
    case 'topic.compact': compactTopic(); return;
    case 'rules.reload': loadRules(); toast(t('toast.rulesReloaded')); return;
    case 'help': toast(t('pal.note')); return;
    case 'stub': default: toast(t('app.comingSoon'), 'warn'); return;
  }
}
function openPalette() { $('paletteOverlay').classList.add('open'); $('palInput').value = ''; renderPalette(); setTimeout(() => $('palInput').focus(), 30); }
function closePalette() { $('paletteOverlay').classList.remove('open'); }
function renderPalette(filter = '') {
  const q = filter.toLowerCase();
  let html = '';
  for (const grp of COMMANDS) {
    const items = grp.items.filter(([c, d]) => !q || c.toLowerCase().includes(q) || t(d).toLowerCase().includes(q) || (I18N.en[d] || '').toLowerCase().includes(q));
    if (!items.length) continue;
    html += `<div class="pal-group">${t(grp.g)}</div>`;
    for (const [cmd, descKey, action, tag] of items) {
      const parts = cmd.split(' ');
      const base = parts[0], rest = parts.slice(1).join(' ');
      html += `<div class="pal-item" onclick='runCommandAction(${JSON.stringify(action)})'>
        <span class="cmd">${esc(base)}${rest ? ` <span class="arg">${esc(rest)}</span>` : ''}</span>
        <span class="desc">${t(descKey)}</span>
        ${tag ? `<span class="tag">${t('pal.autoOnly')}</span>` : ''}
        ${action === 'stub' ? `<span class="tag">[P2]</span>` : ''}
      </div>`;
    }
  }
  $('palList').innerHTML = html || `<div style="padding:22px;text-align:center;color:var(--t-3);font-size:12px">${t('pal.noMatch')}</div>`;
}

/* ---------------- topic rename (inline) ---------------- */
function startRenameTopic() {
  const tp = curTopics().find((x) => x.id === curTopicId());
  if (!tp) { toast(t('sidebar.noTopicsShort'), 'warn'); return; }
  const crumb = $('chatCrumb');
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.value = tp.title;
  crumb.replaceWith(input);
  input.focus();
  input.select();
  const finish = async (save) => {
    const title = input.value.trim();
    input.replaceWith(crumb);
    if (save && title && title !== tp.title) {
      try {
        await api(`/api/topics/${tp.id}`, { method: 'PATCH', body: { title } });
        toast(t('toast.topicRenamed2'));
      } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
    }
    updateChatHead();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

/* ---------------- events binding ---------------- */
function bind() {
  if (desktopBrowser.enabled) {
    desktopBrowserInitUi();
    desktopBrowserLinkIntercept($('streamInner'));
  }
  $('wsBtn').addEventListener('click', toggleWsPop);
  $('newTopicBtn').addEventListener('click', createTopic);
  $('topicFilter').addEventListener('input', renderTopics);
  $('sendBtn').addEventListener('click', () => sendMessage());
  $('composerInput').addEventListener('input', onComposerInput);
  $('composerInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(e.altKey ? 'queue' : undefined); }
  });
  $('composerInput').addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); addPendingImages(files); }
  });
  $('attachBtn')?.addEventListener('click', () => $('attachInput').click());
  $('attachInput')?.addEventListener('change', (e) => {
    addPendingImages([...(e.target.files || [])]);
    e.target.value = '';
  });
  const composerBox = $('composerBox');
  composerBox.addEventListener('dragover', (e) => { e.preventDefault(); composerBox.classList.add('dragover'); });
  composerBox.addEventListener('dragleave', () => composerBox.classList.remove('dragover'));
  composerBox.addEventListener('drop', (e) => {
    e.preventDefault();
    composerBox.classList.remove('dragover');
    const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) addPendingImages(files);
  });
  $('compactBtn').addEventListener('click', compactTopic);
  $('modelPill').addEventListener('click', openModelPicker);
  $('keyPill')?.addEventListener('click', (e) => { e.stopPropagation(); toggleKeySel(); });
  $('paletteBtn').addEventListener('click', openPalette);
  $('composerPaletteBtn').addEventListener('click', openPalette);
  $('settingsBtn').addEventListener('click', () => openSettings());
  $('settingsClose').addEventListener('click', closeSettings);
  $('undoBtn').addEventListener('click', () => toast(t('app.comingSoon'), 'warn'));
  $('tasksBtn').addEventListener('click', () => {
    switchPane('todos');
    setTimeout(() => { const el = $('activitySection'); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' }); }, 50);
  });
  $('supervisorChip')?.addEventListener('click', toggleSupervisorChipDropdown);
  $('topicPatrolHead')?.addEventListener('click', () => {
    const topicId = curTopicId();
    if (!topicId) return;
    // Effective state: undefined means collapsed-by-default, so flip against that.
    const effectiveCollapsed = state.patrolCollapsedByTopic[topicId] !== false;
    state.patrolCollapsedByTopic[topicId] = !effectiveCollapsed;
    try { localStorage.setItem('ia.patrolCollapsedByTopic', JSON.stringify(state.patrolCollapsedByTopic)); } catch {}
    renderTopicPatrolBar(state.supervisorByTopic[topicId] || null);
  });
  $('rulesBtn').addEventListener('click', () => switchPane('rules'));
  $('renameTopicBtn').addEventListener('click', startRenameTopic);
  $('wrongRouteBtn').addEventListener('click', (e) => {
    const last = state.lastRouteDecision[state.currentSessionId];
    if (!last) { toast(t('chat.noRouteYet'), 'warn'); return; }
    openRouteFix(last.routeDecisionId, e.currentTarget);
  });
  $('manageProvidersLink').addEventListener('click', () => { closeModelPicker(); openSettings('providers'); });
  $('catBtn').addEventListener('click', refreshCatalog);
  $('memSearch').addEventListener('input', (e) => {
    clearTimeout(memSearchTimer);
    memSearchTimer = setTimeout(() => loadMemory(e.target.value.trim() || undefined), 300);
  });
  $('pvFilter').addEventListener('input', renderProviders);
  $('todoAddBtn').addEventListener('click', todoAdd);
  $('todoAddInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') todoAdd(); });
  $('rulesReload').addEventListener('click', () => { loadRules(); toast(t('toast.rulesReloaded')); });
  $('sessListBtn').addEventListener('click', () => toggleWsPop());
  $('sessNewBtn').addEventListener('click', () => { $('wsPop').classList.add('open'); wsShowForm('new'); });
  $('wsBrowseBtn')?.addEventListener('click', openDirPicker);
  $('dpUp').addEventListener('click', dpUp);
  $('dpCancel').addEventListener('click', closeDirPicker);
  $('dpSelect').addEventListener('click', dpSelectCurrent);
  $('dpCrumbs').addEventListener('click', (e) => {
    const seg = e.target.closest('.crumb-seg');
    if (!seg) return;
    const p = seg.dataset.p;
    if (p === '') loadDir(null);
    else if (p) loadDir(p);
  });
  $('taskNewAct').addEventListener('click', () => toast(t('app.comingSoon'), 'warn'));
  $('memDecideAct').addEventListener('click', () => toast(t('toast.decide')));
  document.querySelectorAll('.insp-tab').forEach((b) => b.addEventListener('click', () => switchPane(b.dataset.pane)));
  document.querySelectorAll('.st-nav-item').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.st-nav-item').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.st-sec').forEach((s) => s.classList.toggle('on', s.dataset.ssec === b.dataset.ssec));
  }));
  document.querySelectorAll('#routerSeg button').forEach((b) => b.addEventListener('click', () => setRouterMode(b.dataset.mode)));
  document.querySelectorAll('#settingsRouterSeg button').forEach((b) => b.addEventListener('click', () => setRouterMode(b.dataset.mode)));
  $('proxySaveBtn')?.addEventListener('click', saveProxy);
  $('mcpPill')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const pop = $('mcpPop');
    const opening = pop.style.display === 'none';
    pop.style.display = opening ? 'block' : 'none';
    if (opening) { renderMcpList(); void loadMcpStatus(); }
  });
  $('quotaPill')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const pop = $('quotaPop');
    const opening = pop.style.display === 'none';
    pop.style.display = opening ? 'block' : 'none';
    if (opening) { renderQuotaList(); void loadQuotas(true); }
  });
  document.addEventListener('click', (e) => {
    const wrap = $('mcpWrap');
    const pop = $('mcpPop');
    if (wrap && pop && !wrap.contains(e.target)) pop.style.display = 'none';
    const qWrap = $('quotaWrap');
    const qPop = $('quotaPop');
    if (qWrap && qPop && !qWrap.contains(e.target)) qPop.style.display = 'none';
    const sWrap = $('supervisorChipWrap');
    const sPop = $('supervisorChipPop');
    if (sWrap && sPop && !sWrap.contains(e.target)) sPop.style.display = 'none';
  });
  $('crossWsChk')?.addEventListener('change', async (e) => {
    const crossWorkspace = e.target.checked;
    try {
      await api('/api/config/memory', { method: 'PUT', body: { crossWorkspace } });
      toast(t('toast.crossWsSaved', { state: crossWorkspace ? t('toast.crossWsOn') : t('toast.crossWsOff') }));
    } catch (err) {
      e.target.checked = !crossWorkspace;
      toast(t('app.restFailed', { msg: esc(err.message) }), 'error');
    }
  });
  $('taskWriteChk')?.addEventListener('change', async (e) => {
    const allowWrite = e.target.checked;
    try {
      await api('/api/config/tasks', { method: 'PUT', body: { allowWrite } });
      toast(t('toast.taskWriteSaved', { state: allowWrite ? t('toast.taskWriteOn') : t('toast.taskWriteOff') }));
    } catch (err) {
      e.target.checked = !allowWrite;
      toast(t('app.restFailed', { msg: esc(err.message) }), 'error');
    }
  });
  $('taskMaxConcurrentInput')?.addEventListener('change', async (e) => {
    const input = e.target;
    let maxConcurrent = parseInt(input.value, 10);
    if (!Number.isFinite(maxConcurrent)) maxConcurrent = 1;
    maxConcurrent = Math.max(1, Math.min(8, maxConcurrent));
    try {
      const r = await api('/api/config/tasks', { method: 'PUT', body: { maxConcurrent } });
      input.value = r.maxConcurrent;
      toast(t('toast.taskMaxConcurrentSaved', { n: r.maxConcurrent }));
    } catch (err) {
      toast(t('app.restFailed', { msg: esc(err.message) }), 'error');
    }
  });
  $('taskLivenessInput')?.addEventListener('change', async (e) => {
    const input = e.target;
    let secs = parseInt(input.value, 10);
    if (!Number.isFinite(secs)) secs = 300;
    secs = Math.max(0, Math.min(3600, secs));
    try {
      const r = await api('/api/config/tasks', { method: 'PUT', body: { livenessTimeoutSeconds: secs } });
      input.value = r.livenessTimeoutSeconds;
      toast(t('toast.taskLivenessSaved', { n: r.livenessTimeoutSeconds }));
    } catch (err) {
      toast(t('app.restFailed', { msg: esc(err.message) }), 'error');
    }
  });
  $('rememberTokenChk')?.addEventListener('change', async (e) => {
    const rememberToken = e.target.checked;
    try {
      await api('/api/config/web', { method: 'PUT', body: { rememberToken } });
      // Apply immediately: on = persist the in-memory token now; off = wipe it.
      try {
        if (rememberToken && authToken) localStorage.setItem('ia.token', authToken);
        if (!rememberToken) localStorage.removeItem('ia.token');
      } catch { }
      toast(t('toast.rememberTokenSaved', { state: rememberToken ? t('toast.on') : t('toast.off') }));
    } catch (err) {
      e.target.checked = !rememberToken;
      toast(t('app.restFailed', { msg: esc(err.message) }), 'error');
    }
  });
  $('autoApproveChk')?.addEventListener('change', async (e) => {
    const autoApproveAll = e.target.checked;
    try {
      await api('/api/config/tools', { method: 'PUT', body: { autoApproveAll } });
      toast(t('toast.autoApproveSaved', { state: autoApproveAll ? t('toast.autoApproveOn') : t('toast.autoApproveOff') }));
    } catch (err) {
      e.target.checked = !autoApproveAll;
      toast(t('app.restFailed', { msg: esc(err.message) }), 'error');
    }
  });
  $('mcpAddBtn')?.addEventListener('click', async () => {
    const name = $('mcpNewName').value.trim();
    const target = $('mcpNewTarget').value.trim();
    if (!name || !target) { toast(t('settings.mcpNeedBoth'), 'warn'); return; }
    if ((state.mcpConfig || []).some((s) => s.name === name)) { toast(t('settings.mcpDup'), 'warn'); return; }
    const entry = /^https?:\/\//i.test(target)
      ? { name, url: target }
      : { name, command: splitCommandLine(target) };
    try {
      await saveMcpServers([...(state.mcpConfig || []), entry]);
      $('mcpNewName').value = '';
      $('mcpNewTarget').value = '';
      toast(t('settings.mcpAdded', { name: esc(name) }));
    } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
  });
  $('tokenSubmit')?.addEventListener('click', () => {
    const value = $('tokenInput').value.trim();
    if (!value) return;
    // Token lives only in memory, so reloading would lose it — keep the page
    // alive and reconnect: the server re-sends hello on WS open, driving the
    // full initial load.
    authToken = value;
    // Opt-in: persist immediately on successful gate submit too (the hello that
    // follows would do it anyway, but this survives a failed reconnect).
    try { if (state.rememberToken) localStorage.setItem('ia.token', value); } catch { }
    const g = $('tokenGate');
    if (g) g.style.display = 'none';
    ensureFreshConnection();
    // Probe so a wrong token re-shows the gate with the invalid error instead
    // of failing silently in the reconnect loop.
    api('/api/config').catch(() => { /* 401 handler shows the gate */ });
  });
  $('tokenInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('tokenSubmit')?.click();
  });
  const saveStreak = async () => {
    const streakWarn = parseInt($('streakWarnInput').value, 10);
    const streakBlock = parseInt($('streakBlockInput').value, 10);
    try {
      const r = await api('/api/config/agent', { method: 'PUT', body: { streakWarn, streakBlock } });
      $('streakWarnInput').value = r.streakWarn;
      $('streakBlockInput').value = r.streakBlock;
      toast(t('toast.streakSaved', { warn: r.streakWarn, block: r.streakBlock }));
    } catch (err) {
      toast(t('app.restFailed', { msg: esc(err.message) }), 'error');
      loadConfig();
    }
  };
  $('streakWarnInput')?.addEventListener('change', saveStreak);
  $('streakBlockInput')?.addEventListener('change', saveStreak);
  $('maxStepsInput')?.addEventListener('change', async (e) => {
    const input = e.target;
    let n = parseInt(input.value, 10);
    if (!Number.isFinite(n)) n = 200;
    n = Math.max(5, Math.min(1000, n));
    try {
      const r = await api('/api/config/agent', { method: 'PUT', body: { maxSteps: n } });
      input.value = r.maxSteps;
      toast(t('toast.maxStepsSaved', { n: r.maxSteps }));
    } catch (err) {
      toast(t('app.restFailed', { msg: esc(err.message) }), 'error');
    }
  });
  $('subModelAutoChk')?.addEventListener('change', async (e) => {
    const modelsAuto = e.target.checked;
    try {
      await api('/api/config/tasks', { method: 'PUT', body: { modelsAuto } });
      loadSubModels();
    } catch (err) {
      e.target.checked = !modelsAuto;
      toast(t('app.restFailed', { msg: esc(err.message) }), 'error');
    }
  });
  $('subModelAddBtn')?.addEventListener('click', async () => {
    const spec = $('subModelSelect').value;
    if (!spec) return;
    const slash = spec.indexOf('/');
    const provider = spec.slice(0, slash);
    const model = spec.slice(slash + 1);
    const hint = $('subModelHint').value.trim();
    const models = [...(state.subModels || []), { provider, model, ...(hint ? { hint } : {}) }];
    try {
      await saveSubModels(models);
      $('subModelHint').value = '';
    } catch (e) { toast(t('app.restFailed', { msg: esc(e.message) }), 'error'); }
  });
  $('proxyTestBtn')?.addEventListener('click', testProxy);
  $('dataDirBrowseBtn')?.addEventListener('click', () => openDirPicker({
    start: $('dataDirInput').value.trim(),
    onPick: (p) => { $('dataDirInput').value = p; }, // fill only — no auto-save
  }));
  $('dataDirSaveBtn')?.addEventListener('click', saveDataDir);
  $('ddOverlay')?.addEventListener('click', (e) => { if (e.target === $('ddOverlay')) ddFinish(null); });
  document.querySelectorAll('#langSeg button').forEach((b) => b.addEventListener('click', () => setLang(b.dataset.lang)));
  document.querySelectorAll('.overlay').forEach((o) => o.addEventListener('click', (e) => {
    if (e.target === o) { o.classList.remove('open'); document.querySelectorAll('.msel-pop').forEach((p) => p.classList.remove('open')); }
  }));
  $('palInput').addEventListener('input', (e) => renderPalette(e.target.value));
  $('modelInput').addEventListener('input', (e) => renderModelPicker(e.target.value));
  document.addEventListener('click', (e) => {
    if ($('wsPop').classList.contains('open') && !$('wsPop').contains(e.target) && !$('wsBtn').contains(e.target)) closeWsPop();
    if ($('routeFixPop').classList.contains('open') && !$('routeFixPop').contains(e.target)) $('routeFixPop').classList.remove('open');
    if (!e.target.closest('.msel') && !e.target.closest('#keySelPop')) document.querySelectorAll('.msel-pop').forEach((p) => p.classList.remove('open'));
  });
  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); $('paletteOverlay').classList.contains('open') ? closePalette() : openPalette(); }
    if (mod && e.key.toLowerCase() === 'p') { e.preventDefault(); $('modelOverlay').classList.contains('open') ? closeModelPicker() : openModelPicker(); }
    if (e.key === 'Escape') {
      closePalette(); closeModelPicker(); closeSettings(); closeWsPop(); closeDirPicker();
      ddFinish(null);
      $('routeFixPop').classList.remove('open');
      $('keySelPop').classList.remove('open');
      closeSupervisorChipDropdown();
    }
  });
}

/* ---------------- i18n change hook ---------------- */
window.onLangChange = () => {
  renderWsSwitcher();
  renderTopics();
  renderSupervisorChip();
  renderTopicPatrolBar(state.supervisorByTopic[curTopicId()] || null);
  renderRouterSeg();
  updateComposerState();
  renderApprovalDock();
  renderOverrideChip();
  if (state.keysData) renderProviders();
  if (state.modelsData) { renderModelPicker($('modelInput').value || ''); renderMselBtn('main'); renderMselBtn('aux'); }
  if (curTopicId() && state.msgCache[curTopicId()]) renderHistory(curTopicId());
  if (state.currentTodos) renderTodos(state.currentTodos);
  renderDataDirStatus();
  loadTasks(); loadKb(); loadRules();
  applyI18n($('settingsOverlay'));
  if (!boot.done) bootSetStatus(state.helloDone ? t('boot.loadingSessions') : t('boot.connectingService'));
};

/* ---------------- boot ---------------- */
bind();
setLang(LANG);
bootInit();
renderTopics();
renderStreamEmpty(t('app.connecting'));
renderRouterSeg();
updateComposerState();
// Auth probe: REST calls only happen after WS hello, so a tokenless/bad-token
// client would otherwise sit on a reconnecting socket without ever seeing the
// gate. One cheap probe surfaces 401 immediately.
api('/api/config').catch(() => { /* 401 handler shows the gate */ });
// Quota backstop: refresh every 10min even without turns (server caches 5min).
setInterval(() => { if (wsAlive) loadQuotas(); }, 10 * 60 * 1000);
connect();
