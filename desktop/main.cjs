'use strict';

const { app, BrowserWindow, WebContentsView, dialog, ipcMain, screen, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { fileURLToPath } = require('node:url');
const { spawn } = require('node:child_process');

const APP_TITLE = 'Infinity Agent';
const READY_TIMEOUT_MS = 30_000;
const DEFAULT_BOUNDS = { width: 1280, height: 860 };
const BROWSER_PARTITION = 'persist:ia-browser';

const OAUTH_ALLOW_HOSTS = [
  'github.com',
  '.github.com',
  'auth.openai.com',
  'chatgpt.com',
  'accounts.google.com',
  '.google.com',
  'login.microsoftonline.com',
];

let mainWindow = null;
let sidecar = null;
let sidecarReady = null;
let readyTimer = null;
let closing = false;
let quitting = false;
let restarting = false;
let gracefulDone = false;
let logPath = '';
let closeFlowPromise = null;

const tabs = new Map();
let activeTabId = null;
let tabSeq = 0;
let paneVisible = false;
let paneBounds = null;

function bootFilePath() {
  return path.join(__dirname, 'ui', 'index.html');
}

function stateFilePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function desktopStateFilePath() {
  return path.join(app.getPath('userData'), 'desktop-state.json');
}

function loadDesktopState() {
  try {
    const raw = JSON.parse(fs.readFileSync(desktopStateFilePath(), 'utf8'));
    const lastSidecarPort = Number(raw.lastSidecarPort);
    return {
      lastSidecarPort: Number.isInteger(lastSidecarPort) && lastSidecarPort > 0 && lastSidecarPort <= 65535
        ? lastSidecarPort
        : 0,
    };
  } catch {
    return { lastSidecarPort: 0 };
  }
}

function saveDesktopState(partial) {
  const prev = loadDesktopState();
  const next = {
    ...prev,
    ...partial,
  };
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(desktopStateFilePath(), JSON.stringify(next, null, 2));
  } catch {
    // ignore
  }
}

function pointInRect(x, y, rect) {
  return x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height;
}

function rectIntersects(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function loadWindowState() {
  const primary = screen.getPrimaryDisplay().workArea;
  const fallback = {
    x: Math.round(primary.x + (primary.width - DEFAULT_BOUNDS.width) / 2),
    y: Math.round(primary.y + (primary.height - DEFAULT_BOUNDS.height) / 2),
    width: DEFAULT_BOUNDS.width,
    height: DEFAULT_BOUNDS.height,
    maximized: false,
  };
  try {
    const raw = JSON.parse(fs.readFileSync(stateFilePath(), 'utf8'));
    const rect = {
      x: Number(raw.x),
      y: Number(raw.y),
      width: Number(raw.width),
      height: Number(raw.height),
    };
    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return fallback;
    if (rect.width < 640 || rect.height < 480) return fallback;
    const visible = screen.getAllDisplays().some((d) => rectIntersects(rect, d.workArea) || pointInRect(rect.x, rect.y, d.workArea));
    if (!visible) return fallback;
    return { ...rect, maximized: !!raw.maximized };
  } catch {
    return fallback;
  }
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const b = mainWindow.getBounds();
  const payload = {
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    maximized: mainWindow.isMaximized(),
  };
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(stateFilePath(), JSON.stringify(payload, null, 2));
  } catch {
    // ignore
  }
}

let saveStateTimer = null;
function scheduleSaveState() {
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    saveWindowState();
  }, 250);
}

function appendLog(line) {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, line + '\n');
  } catch {
    // ignore
  }
}

function readLogTail(lines = 40) {
  try {
    const all = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
    return all.slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function sendBootStatus(text, percent) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const safeText = JSON.stringify(String(text || ''));
  const script = `window.__iaSetStatus && window.__iaSetStatus(${safeText}${Number.isFinite(percent) ? `, ${Number(percent)}` : ''});`;
  mainWindow.webContents.executeJavaScript(script).catch(() => {});
}

function sendBootError(text) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.executeJavaScript(`window.__iaSetError && window.__iaSetError(${JSON.stringify(String(text || '启动失败'))});`).catch(() => {});
}

function showStartupError(prefix) {
  const tail = readLogTail(40);
  const message = tail ? `${prefix}\n\n${tail}` : prefix;
  sendBootError(message);
}

function appOrigin() {
  if (!sidecarReady) return '';
  return `http://127.0.0.1:${sidecarReady.port}`;
}

function parseUrlSafe(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isBootFileUrl(rawUrl) {
  const u = parseUrlSafe(rawUrl);
  if (!u || u.protocol !== 'file:') return false;
  const filePath = path.normalize(fileURLToPath(u));
  const bootPath = path.normalize(path.resolve(bootFilePath()));
  return process.platform === 'win32' ? filePath.toLowerCase() === bootPath.toLowerCase() : filePath === bootPath;
}

function isAppUrl(rawUrl) {
  if (isBootFileUrl(rawUrl)) return true;
  const u = parseUrlSafe(rawUrl);
  return !!u && u.protocol === 'http:' && u.hostname === '127.0.0.1' && !!sidecarReady && Number(u.port) === sidecarReady.port;
}

function isTrustedSender(event) {
  const frameUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
  return isAppUrl(frameUrl);
}

function hostAllowedExternal(rawUrl) {
  const u = parseUrlSafe(rawUrl);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  return OAUTH_ALLOW_HOSTS.some((rule) => (rule.startsWith('.') ? host.endsWith(rule) : host === rule));
}

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width < 200 || height < 120) return null;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

function getContentRect() {
  if (!mainWindow || mainWindow.isDestroyed()) return { x: 0, y: 0, width: 0, height: 0 };
  const [width, height] = mainWindow.getContentSize();
  return { x: 0, y: 0, width, height };
}

function tabState(tab) {
  const wc = tab.view.webContents;
  return {
    id: tab.id,
    url: wc.getURL() || tab.lastUrl || '',
    title: wc.getTitle() || tab.lastTitle || 'New Tab',
    loading: wc.isLoading(),
    canGoBack: wc.canGoBack(),
    canGoForward: wc.canGoForward(),
  };
}

function pushBrowserState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const state = {
    visible: paneVisible,
    activeTabId,
    tabs: Array.from(tabs.values()).map(tabState),
  };
  mainWindow.webContents.send('ia:browser-state', state);
}

function applyPaneAttachment() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  for (const tab of tabs.values()) {
    try { mainWindow.contentView.removeChildView(tab.view); } catch {}
  }
  if (!paneVisible || !activeTabId) return;
  const tab = tabs.get(activeTabId);
  if (!tab) return;
  const content = getContentRect();
  const r = normalizeRect(paneBounds) || { x: 0, y: 0, width: 0, height: 0 };
  const x = Math.max(0, Math.min(content.width - 1, r.x));
  const y = Math.max(0, Math.min(content.height - 1, r.y));
  const width = Math.max(0, Math.min(content.width - x, r.width));
  const height = Math.max(0, Math.min(content.height - y, r.height));
  tab.view.setBounds({ x, y, width, height });
  try { mainWindow.contentView.addChildView(tab.view); } catch {}
}

function ensurePaneVisibleByAgent() {
  paneVisible = true;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('ia:browser-show');
  }
  applyPaneAttachment();
  pushBrowserState();
}

function sanitizeBrowserUrl(input, allowFile = false) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('URL 不能为空');
  let value = input.trim();
  if (!/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value)) value = `https://${value}`;
  const url = new URL(value);
  if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString();
  if (allowFile && url.protocol === 'file:') return url.toString();
  throw new Error('仅允许 http/https/file URL');
}

function ringPush(arr, entry, max = 500) {
  arr.push(entry);
  if (arr.length > max) arr.splice(0, arr.length - max);
}

function waitLoad(wc, timeoutMs) {
  return new Promise((resolve) => {
    if (!wc.isLoading()) {
      resolve({ ok: true });
      return;
    }
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      wc.removeListener('did-finish-load', onFinish);
      wc.removeListener('did-fail-load', onFail);
      resolve(result);
    };
    const onFinish = () => finish({ ok: true });
    const onFail = (_event, code, desc) => finish({ ok: false, error: `加载失败: ${code} ${desc}` });
    const timer = setTimeout(() => finish({ ok: false, error: '页面加载超时' }), timeoutMs);
    wc.once('did-finish-load', onFinish);
    wc.once('did-fail-load', onFail);
  });
}

function createTab(initialUrl) {
  tabSeq += 1;
  const id = `tab-${tabSeq}`;
  const view = new WebContentsView({
    webPreferences: {
      partition: BROWSER_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const tab = { id, view, consoleEntries: [], errors: [], lastUrl: '', lastTitle: '' };
  tabs.set(id, tab);
  if (!activeTabId) activeTabId = id;
  const wc = view.webContents;

  wc.setWindowOpenHandler(({ url }) => {
    openPaneUrl(url, true).catch((err) => ringPush(tab.errors, `[window.open] ${err.message}`));
    return { action: 'deny' };
  });
  const blockNonHttpNavigation = (event, url) => {
    const u = parseUrlSafe(url);
    if (!u || !['http:', 'https:'].includes(u.protocol)) event.preventDefault();
  };
  wc.on('will-navigate', blockNonHttpNavigation);
  wc.on('will-redirect', blockNonHttpNavigation);
  wc.on('console-message', (...args) => {
    let level = 0;
    let message = '';
    let line = 0;
    let sourceId = '';
    if (args.length >= 5) {
      level = Number(args[1]) || 0;
      message = String(args[2] || '');
      line = Number(args[3]) || 0;
      sourceId = String(args[4] || '');
    } else if (args[1] && typeof args[1] === 'object') {
      const d = args[1];
      level = Number(d.level) || 0;
      message = String(d.message || '');
      line = Number(d.lineNumber || d.line) || 0;
      sourceId = String(d.sourceId || d.source || '');
    }
    ringPush(tab.consoleEntries, { level, message, sourceId, line, ts: new Date().toISOString() });
  });
  wc.on('render-process-gone', (_event, details) => {
    ringPush(tab.errors, `render-process-gone: ${details?.reason || 'unknown'}`);
    pushBrowserState();
  });
  wc.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
    if (isMainFrame === false) return;
    ringPush(tab.errors, `did-fail-load ${code}: ${desc} (${url || ''})`);
    pushBrowserState();
  });
  const sync = () => {
    tab.lastUrl = wc.getURL() || tab.lastUrl;
    tab.lastTitle = wc.getTitle() || tab.lastTitle;
    pushBrowserState();
  };
  wc.on('did-start-loading', sync);
  wc.on('did-stop-loading', sync);
  wc.on('did-navigate', sync);
  wc.on('did-navigate-in-page', sync);
  wc.on('page-title-updated', sync);

  if (initialUrl) {
    wc.loadURL(initialUrl).catch((err) => ringPush(tab.errors, `loadURL failed: ${err.message}`));
  }
  applyPaneAttachment();
  pushBrowserState();
  return tab;
}

function activeTab() {
  return activeTabId ? tabs.get(activeTabId) || null : null;
}

function closeTab(tabId) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.contentView.removeChildView(tab.view); } catch {}
  }
  try { tab.view.webContents.destroy(); } catch {}
  tabs.delete(tabId);
  if (activeTabId === tabId) {
    activeTabId = tabs.size ? Array.from(tabs.keys())[tabs.size - 1] : null;
  }
  applyPaneAttachment();
  pushBrowserState();
}

async function openPaneUrl(urlLike, newTab = false, allowFile = false) {
  const url = sanitizeBrowserUrl(urlLike, allowFile);
  paneVisible = true;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ia:browser-show');
  let tab = activeTab();
  if (!tab || newTab) {
    tab = createTab();
    activeTabId = tab.id;
  }
  await tab.view.webContents.loadURL(url);
  const loaded = await waitLoad(tab.view.webContents, 15_000);
  if (!loaded.ok) throw new Error(loaded.error || '加载失败');
  applyPaneAttachment();
  pushBrowserState();
  return { tabId: tab.id, url: tab.view.webContents.getURL() || url, title: tab.view.webContents.getTitle() || '' };
}

function requireTab() {
  const tab = activeTab();
  if (!tab) throw new Error('没有可用的浏览器标签页');
  return tab;
}

async function bridgeSnapshot(tab) {
  const result = await tab.view.webContents.executeJavaScript(`(() => {
    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      if (!style || style.visibility === 'hidden' || style.display === 'none') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const implicitRole = (el) => {
      const tag = el.tagName.toLowerCase();
      if (tag === 'a') return 'link';
      if (tag === 'button') return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'submit' || type === 'button') return 'button';
        return 'textbox';
      }
      if (el.hasAttribute('contenteditable')) return 'textbox';
      return tag;
    };
    const a11yName = (el) => {
      const aria = el.getAttribute('aria-label');
      if (aria) return aria.trim();
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const text = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ').trim();
        if (text) return text;
      }
      for (const attr of ['alt', 'title', 'placeholder']) {
        const v = el.getAttribute(attr);
        if (v) return v.trim();
      }
      if (el instanceof HTMLInputElement && el.value) return el.value.trim();
      return (el.innerText || el.textContent || '').trim();
    };
    const list = [];
    let seq = 1;
    const sel = 'a,button,input,textarea,select,[role],[onclick],[contenteditable],[tabindex]';
    for (const el of document.querySelectorAll(sel)) {
      if (!isVisible(el)) continue;
      let ref = el.getAttribute('data-ia-ref');
      if (!ref) {
        ref = 'e' + seq++;
        el.setAttribute('data-ia-ref', ref);
      }
      list.push({
        ref,
        role: el.getAttribute('role') || implicitRole(el),
        name: a11yName(el).slice(0, 80),
        tag: el.tagName.toLowerCase(),
      });
      if (list.length >= 300) break;
    }
    return {
      text: (document.body?.innerText || '').trim().slice(0, 15000),
      elements: list,
    };
  })()`, true);
  return {
    tabId: tab.id,
    url: tab.view.webContents.getURL() || '',
    title: tab.view.webContents.getTitle() || '',
    text: result?.text || '',
    elements: Array.isArray(result?.elements) ? result.elements : [],
  };
}

async function bridgeClick(tab, params) {
  const ref = typeof params.ref === 'string' ? params.ref : '';
  const selector = typeof params.selector === 'string' ? params.selector : '';
  if (!ref && !selector) throw new Error('click 需要 ref 或 selector');
  const hit = await tab.view.webContents.executeJavaScript(`(() => {
    const ref = ${JSON.stringify(ref)};
    const selector = ${JSON.stringify(selector)};
    const el = ref ? document.querySelector('[data-ia-ref=\"' + ref.replace(/\"/g, '\\\\\"') + '\"]') : (selector ? document.querySelector(selector) : null);
    if (!el) return { ok:false, error:'元素不存在' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    if (rect.width > 1 && rect.height > 1) {
      return { ok:true, fallback:false, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    }
    try { el.click(); } catch {}
    return { ok:true, fallback:true };
  })()`, true);
  if (!hit?.ok) throw new Error(hit?.error || '点击失败');
  let navStarted = false;
  const onNav = () => { navStarted = true; };
  tab.view.webContents.once('did-start-navigation', onNav);
  if (!hit.fallback) {
    tab.view.webContents.sendInputEvent({ type: 'mouseMove', x: hit.x, y: hit.y, button: 'left' });
    tab.view.webContents.sendInputEvent({ type: 'mouseDown', x: hit.x, y: hit.y, button: 'left', clickCount: 1 });
    tab.view.webContents.sendInputEvent({ type: 'mouseUp', x: hit.x, y: hit.y, button: 'left', clickCount: 1 });
  }
  await new Promise((r) => setTimeout(r, 300));
  if (navStarted || tab.view.webContents.isLoading()) {
    await waitLoad(tab.view.webContents, 10_000);
  }
  return { url: tab.view.webContents.getURL() || '', title: tab.view.webContents.getTitle() || '' };
}

async function bridgeType(tab, params) {
  const ref = typeof params.ref === 'string' ? params.ref : '';
  const selector = typeof params.selector === 'string' ? params.selector : '';
  const text = typeof params.text === 'string' ? params.text : '';
  if (!ref && !selector) throw new Error('type 需要 ref 或 selector');
  const focused = await tab.view.webContents.executeJavaScript(`(() => {
    const ref = ${JSON.stringify(ref)};
    const selector = ${JSON.stringify(selector)};
    const clear = ${params.clear ? 'true' : 'false'};
    const el = ref ? document.querySelector('[data-ia-ref=\"' + ref.replace(/\"/g, '\\\\\"') + '\"]') : (selector ? document.querySelector(selector) : null);
    if (!el) return false;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    if (el.focus) el.focus();
    if (clear && 'value' in el) {
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return true;
  })()`, true);
  if (!focused) throw new Error('输入目标不存在');
  if (text) await tab.view.webContents.insertText(text);
  if (params.submit) {
    tab.view.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    tab.view.webContents.sendInputEvent({ type: 'char', keyCode: 'Enter' });
    tab.view.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    if (tab.view.webContents.isLoading()) await waitLoad(tab.view.webContents, 10_000);
  }
  return { url: tab.view.webContents.getURL() || '', title: tab.view.webContents.getTitle() || '' };
}

async function bridgeScreenshot(tab) {
  const oldVisible = paneVisible;
  const oldBounds = paneBounds ? { ...paneBounds } : null;
  if (!paneVisible) paneVisible = true;
  if (!paneBounds || paneBounds.width <= 0 || paneBounds.height <= 0) {
    paneBounds = { x: 0, y: 0, width: 1280, height: 800 };
  }
  applyPaneAttachment();
  await new Promise((resolve) => setTimeout(resolve, 120));
  let image = await tab.view.webContents.capturePage();
  paneVisible = oldVisible;
  paneBounds = oldBounds;
  applyPaneAttachment();
  if (image.getSize().width > 1280) {
    const ratio = 1280 / image.getSize().width;
    image = image.resize({ width: 1280, height: Math.max(1, Math.round(image.getSize().height * ratio)) });
  }
  const size = image.getSize();
  return {
    mime: 'image/png',
    data: image.toPNG().toString('base64'),
    width: size.width,
    height: size.height,
  };
}

async function bridgeEval(tab, params) {
  if (typeof params.expression !== 'string' || !params.expression.trim()) throw new Error('expression 不能为空');
  try {
    const value = await tab.view.webContents.executeJavaScript(params.expression, true);
    let text;
    try { text = JSON.stringify(value); } catch { text = String(value); }
    if (text.length > 20000) text = text.slice(0, 20000);
    return { value: text };
  } catch (err) {
    throw new Error(err?.message || 'eval 执行失败');
  }
}

async function handleBrowserReq(req) {
  ensurePaneVisibleByAgent();
  try {
    if (req.method === 'open') {
      const result = await openPaneUrl(req.params?.url, !!req.params?.newTab, true);
      return { id: req.id, ok: true, result };
    }
    if (req.method === 'tabs') {
      const result = { tabs: Array.from(tabs.values()).map((tab) => ({ id: tab.id, url: tab.view.webContents.getURL() || '', title: tab.view.webContents.getTitle() || 'New Tab', active: tab.id === activeTabId })) };
      return { id: req.id, ok: true, result };
    }
    const tab = requireTab();
    if (req.method === 'snapshot') return { id: req.id, ok: true, result: await bridgeSnapshot(tab) };
    if (req.method === 'click') return { id: req.id, ok: true, result: await bridgeClick(tab, req.params || {}) };
    if (req.method === 'type') return { id: req.id, ok: true, result: await bridgeType(tab, req.params || {}) };
    if (req.method === 'screenshot') return { id: req.id, ok: true, result: await bridgeScreenshot(tab) };
    if (req.method === 'console') {
      const result = { entries: tab.consoleEntries.slice(-200), errors: tab.errors.slice(-200) };
      if (req.params?.clear) {
        tab.consoleEntries = [];
        tab.errors = [];
      }
      return { id: req.id, ok: true, result };
    }
    if (req.method === 'eval') return { id: req.id, ok: true, result: await bridgeEval(tab, req.params || {}) };
    return { id: req.id, ok: false, error: `未知浏览器方法: ${req.method}` };
  } catch (err) {
    return { id: req.id, ok: false, error: err?.message || String(err) };
  }
}

function parseReadyLine(line) {
  if (!line.startsWith('IA_READY ')) return null;
  try {
    const raw = JSON.parse(line.slice('IA_READY '.length));
    const port = Number(raw.port);
    const token = typeof raw.token === 'string' ? raw.token : '';
    if (!Number.isInteger(port) || port <= 0 || !token) return null;
    return { port, token };
  } catch {
    return null;
  }
}

function redactReadyLine(line) {
  const ready = parseReadyLine(line);
  if (!ready) return line;
  return `IA_READY ${JSON.stringify({ port: ready.port, token: '<redacted>' })}`;
}

function parseBrowserReqLine(line) {
  if (!line.startsWith('IA_BROWSER_REQ ')) return null;
  try {
    const raw = JSON.parse(line.slice('IA_BROWSER_REQ '.length));
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.id !== 'string' || typeof raw.method !== 'string') return null;
    return { id: raw.id, method: raw.method, params: raw.params && typeof raw.params === 'object' ? raw.params : {} };
  } catch {
    return null;
  }
}

function writeBrowserRes(payload) {
  if (!sidecar || !sidecar.stdin || sidecar.stdin.destroyed) return;
  try {
    sidecar.stdin.write(`IA_BROWSER_RES ${JSON.stringify(payload)}\n`);
  } catch {
    // ignore
  }
}

function buildSidecarSpec() {
  const repoRoot = path.resolve(__dirname, '..');
  const desktopState = loadDesktopState();
  const preferredPort = desktopState.lastSidecarPort > 0 ? desktopState.lastSidecarPort : 0;
  const env = {
    ...process.env,
    IA_DESKTOP: '1',
    IA_PORT: String(preferredPort),
    IA_NO_BROWSER: '1',
    IA_HOME: app.getPath('userData'),
    IA_WEB_DIR: app.isPackaged ? path.join(process.resourcesPath, 'web') : path.resolve(__dirname, '..', 'web', 'public'),
  };
  if (app.isPackaged) {
    const exe = process.platform === 'win32' ? 'infinity-agent-server.exe' : 'infinity-agent-server';
    return { command: path.join(process.resourcesPath, 'bin', exe), args: [], cwd: os.homedir(), env, shell: false };
  }
  const custom = process.env.IA_SIDECAR_CMD;
  if (custom && custom.trim()) {
    if (process.platform === 'win32') {
      return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', custom], cwd: repoRoot, env, shell: false };
    }
    return { command: '/bin/sh', args: ['-lc', custom], cwd: repoRoot, env, shell: false };
  }
  return { command: 'bun', args: ['run', 'src/server/index.ts'], cwd: repoRoot, env, shell: false };
}

function clearReadyTimer() {
  if (readyTimer) {
    clearTimeout(readyTimer);
    readyTimer = null;
  }
}

function forceKill(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `taskkill /T /F /PID ${proc.pid}`], { windowsHide: true, stdio: 'ignore' })
      .on('error', () => { try { proc.kill('SIGKILL'); } catch {} });
  } else {
    try { proc.kill('SIGKILL'); } catch {}
  }
}

function waitExit(proc, timeoutMs) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) {
      resolve(true);
      return;
    }
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.removeListener('exit', onExit);
      resolve(ok);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    proc.once('exit', onExit);
  });
}

async function apiRequest(method, route, timeoutMs = 3000) {
  if (!sidecarReady) return null;
  const url = new URL(route, appOrigin());
  return new Promise((resolve) => {
    const req = http.request(url, {
      method,
      headers: { authorization: `Bearer ${sidecarReady.token}` },
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          resolve(null);
          return;
        }
        try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function stopSidecar() {
  const proc = sidecar;
  if (!proc) return;
  clearReadyTimer();
  try { if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end(); } catch {}
  await apiRequest('POST', '/api/shutdown');
  let exited = await waitExit(proc, 5000);
  if (!exited) {
    forceKill(proc);
    exited = await waitExit(proc, 1500);
  }
  if (!exited) {
    try { proc.kill('SIGKILL'); } catch {}
  }
  if (sidecar === proc) sidecar = null;
  sidecarReady = null;
}

async function startSidecar() {
  const spec = buildSidecarSpec();
  sidecarReady = null;
  logPath = path.join(app.getPath('userData'), 'server.log');
  appendLog(`=== desktop start ${new Date().toISOString()} ===`);
  sidecar = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    shell: spec.shell,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  sendBootStatus('正在启动服务…', 20);
  let stdoutBuf = '';
  let stderrBuf = '';
  sidecar.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx).replace(/\r$/, '');
      stdoutBuf = stdoutBuf.slice(idx + 1);
      appendLog(redactReadyLine(line));
      const ready = parseReadyLine(line);
      if (ready) {
        sidecarReady = ready;
        saveDesktopState({ lastSidecarPort: ready.port });
        clearReadyTimer();
        sendBootStatus('服务已就绪，正在加载界面…', 60);
        mainWindow.loadURL(`${appOrigin()}/?token=${encodeURIComponent(ready.token)}`).then(() => {
          pushBrowserState();
        }).catch((err) => appendLog(`[desktop] loadURL failed: ${err.message}`));
        continue;
      }
      const req = parseBrowserReqLine(line);
      if (req) {
        handleBrowserReq(req).then(writeBrowserRes).catch((err) => writeBrowserRes({ id: req.id, ok: false, error: err.message }));
      }
    }
  });
  sidecar.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stderrBuf.indexOf('\n')) >= 0) {
      const line = stderrBuf.slice(0, idx).replace(/\r$/, '');
      stderrBuf = stderrBuf.slice(idx + 1);
      appendLog(line);
    }
  });
  sidecar.once('exit', async (code, signal) => {
    if (stdoutBuf.trim()) appendLog(redactReadyLine(stdoutBuf.trim()));
    if (stderrBuf.trim()) appendLog(stderrBuf.trim());
    appendLog(`[desktop] sidecar exit code=${code} signal=${signal || ''}`);
    const hadReady = !!sidecarReady;
    sidecarReady = null;
    sidecar = null;
    if (quitting || closing) return;
    if (!hadReady) {
      clearReadyTimer();
      showStartupError('服务启动失败或未在 30 秒内就绪');
      return;
    }
    if (restarting) return;
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: APP_TITLE,
      message: '服务意外退出',
      buttons: ['重启服务', '退出'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (choice.response === 0) {
      restarting = true;
      try {
        await mainWindow.loadFile(bootFilePath());
        sendBootStatus('正在启动服务…', 20);
        await startSidecar();
      } finally {
        restarting = false;
      }
    } else {
      quitting = true;
      app.quit();
    }
  });
  clearReadyTimer();
  readyTimer = setTimeout(() => {
    if (!sidecarReady && sidecar) {
      appendLog('[desktop] IA_READY timeout');
      forceKill(sidecar);
      showStartupError('服务启动超时（30 秒内未就绪）');
    }
  }, READY_TIMEOUT_MS);
}

function openNavigationInPane(rawUrl) {
  openPaneUrl(rawUrl, true).catch((err) => appendLog(`[desktop] pane open failed: ${err.message}`));
}

function applyNavPolicy(wc) {
  wc.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) return { action: 'allow' };
    const parsed = parseUrlSafe(url);
    if (!parsed) return { action: 'deny' };
    if (parsed.protocol === 'mailto:') {
      shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      if (hostAllowedExternal(url)) {
        shell.openExternal(url).catch(() => {});
      } else {
        openNavigationInPane(url);
      }
      return { action: 'deny' };
    }
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    const parsed = parseUrlSafe(url);
    if (!parsed) {
      event.preventDefault();
      return;
    }
    if (parsed.protocol === 'mailto:') {
      event.preventDefault();
      shell.openExternal(url).catch(() => {});
      return;
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      event.preventDefault();
      if (hostAllowedExternal(url)) shell.openExternal(url).catch(() => {});
      else openNavigationInPane(url);
      return;
    }
    event.preventDefault();
  });
}

async function runGracefulCloseFlow() {
  if (closeFlowPromise) return closeFlowPromise;
  closeFlowPromise = (async () => {
    if (quitting || gracefulDone) return;
    closing = true;
    try {
      const activity = await apiRequest('GET', '/api/activity', 3000);
      const active = (activity?.activeTurns || 0) + (activity?.runningTasks || 0) + (activity?.runningShells || 0);
      if (active > 0) {
        const choice = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: APP_TITLE,
          message: `还有 ${active} 个任务/命令在运行，关闭会中断它们。确定退出？`,
          buttons: ['退出', '取消'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        });
        if (choice.response !== 0) return;
      }
      await stopSidecar();
      gracefulDone = true;
      quitting = true;
      app.quit();
    } finally {
      closing = false;
      closeFlowPromise = null;
    }
  })();
  return closeFlowPromise;
}

async function handleClose(event) {
  if (quitting || gracefulDone) return;
  event.preventDefault();
  void runGracefulCloseFlow();
}

function createWindow() {
  const ws = loadWindowState();
  mainWindow = new BrowserWindow({
    x: ws.x,
    y: ws.y,
    width: ws.width,
    height: ws.height,
    title: APP_TITLE,
    icon: path.join(__dirname, 'icon.png'),
    show: true,
    autoHideMenuBar: true,
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (ws.maximized) mainWindow.maximize();
  applyNavPolicy(mainWindow.webContents);
  mainWindow.on('close', (event) => { void handleClose(event); });
  mainWindow.on('move', scheduleSaveState);
  mainWindow.on('resize', scheduleSaveState);
  mainWindow.on('maximize', scheduleSaveState);
  mainWindow.on('unmaximize', scheduleSaveState);
  mainWindow.on('restore', () => { applyPaneAttachment(); pushBrowserState(); });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadFile(bootFilePath()).then(() => sendBootStatus('正在启动服务…', 20)).catch((err) => sendBootError(`加载启动页失败: ${err.message}`));
}

function registerIpc() {
  const assertTrusted = (event) => {
    if (!isTrustedSender(event)) throw new Error('forbidden');
  };

  ipcMain.handle('ia:app-restart', async (event) => {
    assertTrusted(event);
    if (restarting) return { ok: true };
    restarting = true;
    app.relaunch();
    await stopSidecar();
    gracefulDone = true;
    quitting = true;
    app.quit();
    return { ok: true };
  });

  ipcMain.handle('ia:browser-open', async (event, arg) => {
    assertTrusted(event);
    return openPaneUrl(arg?.url, false, false);
  });
  ipcMain.handle('ia:browser-set-bounds', (event, rect) => {
    assertTrusted(event);
    const prevVisible = paneVisible;
    const prevBounds = paneBounds ? { ...paneBounds } : null;
    if (rect === null) {
      paneVisible = false;
      paneBounds = null;
    } else {
      const parsed = normalizeRect(rect);
      if (!parsed) throw new Error('invalid rect');
      paneVisible = true;
      paneBounds = parsed;
    }
    applyPaneAttachment();
    const sameVisible = prevVisible === paneVisible;
    const sameBounds = (prevBounds === null && paneBounds === null)
      || (prevBounds && paneBounds
        && prevBounds.x === paneBounds.x
        && prevBounds.y === paneBounds.y
        && prevBounds.width === paneBounds.width
        && prevBounds.height === paneBounds.height);
    if (!(sameVisible && sameBounds)) {
      pushBrowserState();
    }
    return { ok: true };
  });
  ipcMain.handle('ia:browser-navigate', async (event, arg) => {
    assertTrusted(event);
    return openPaneUrl(arg?.url, false, false);
  });
  ipcMain.handle('ia:browser-back', (event) => {
    assertTrusted(event);
    const tab = requireTab();
    if (tab.view.webContents.canGoBack()) tab.view.webContents.goBack();
    pushBrowserState();
    return { ok: true };
  });
  ipcMain.handle('ia:browser-forward', (event) => {
    assertTrusted(event);
    const tab = requireTab();
    if (tab.view.webContents.canGoForward()) tab.view.webContents.goForward();
    pushBrowserState();
    return { ok: true };
  });
  ipcMain.handle('ia:browser-reload', (event) => {
    assertTrusted(event);
    const tab = requireTab();
    tab.view.webContents.reload();
    pushBrowserState();
    return { ok: true };
  });
  ipcMain.handle('ia:browser-select-tab', (event, arg) => {
    assertTrusted(event);
    if (!tabs.has(arg?.id)) throw new Error('标签不存在');
    activeTabId = arg.id;
    applyPaneAttachment();
    pushBrowserState();
    return { ok: true };
  });
  ipcMain.handle('ia:browser-close-tab', (event, arg) => {
    assertTrusted(event);
    if (typeof arg?.id !== 'string') throw new Error('id required');
    closeTab(arg.id);
    return { ok: true };
  });
  ipcMain.handle('ia:browser-new-tab', (event) => {
    assertTrusted(event);
    const tab = createTab('about:blank');
    activeTabId = tab.id;
    paneVisible = true;
    applyPaneAttachment();
    pushBrowserState();
    return { id: tab.id };
  });
}

function ensureSyncKilled() {
  if (!sidecar) return;
  try { if (sidecar.stdin && !sidecar.stdin.destroyed) sidecar.stdin.end(); } catch {}
  if (sidecar.exitCode === null) forceKill(sidecar);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    createWindow();
    registerIpc();
    await startSidecar();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else if (mainWindow) mainWindow.focus();
    });
  });

  app.on('before-quit', (event) => {
    if (gracefulDone || !sidecar || sidecar.exitCode !== null) {
      quitting = true;
      return;
    }
    event.preventDefault();
    void runGracefulCloseFlow();
  });
  app.on('will-quit', () => {
    ensureSyncKilled();
    saveWindowState();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
