// Agent Cursor service worker.
// - Connects to the local hub via Native Messaging (Chrome launches hub.js; no network ports).
// - Each agent session gets its own tab group and its own on-page cursor.
// - Input is delivered with CDP (chrome.debugger), so the user's real mouse is never touched.

import {
  installLib, installCursor, removeCursor, snapshotPage, findInPage, locateRef, resolveLocator,
  readElement, prepareTyping, selectOptions, checkedState, pageHasText, installRecorder,
  installAsk, removeAsk, waitDomQuiet,
} from './page-scripts.js';

const HOST_NAME = 'com.agentcursor.hub';
const GROUP_COLORS = ['green', 'blue', 'purple', 'orange', 'pink', 'cyan', 'red', 'yellow'];
const COLOR_HEX = {
  grey: '#5f6368', blue: '#1a73e8', red: '#d93025', yellow: '#e37400', green: '#188038',
  pink: '#d01884', purple: '#9334e6', cyan: '#007b83', orange: '#e8710a',
};
const MAX_CONSOLE = 300;
const MAX_NETWORK = 600;
const MAX_TEACH_SHOTS = 80;

// Methods allowed while the user has paused an agent (they only observe, never change the page).
const ALLOWED_WHILE_PAUSED = new Set([
  'snapshot', 'find', 'screenshot', 'console', 'network_requests', 'network_request', 'info', 'read',
  'resolve', 'wait_for', 'ask_user', 'release', 'teach', 'pdf',
]);
const pausedError = (s) => new Error(
  `PAUSED: the user paused ${s.agent} to take over the browser. Do not retry on your own. ` +
  'Wait until the user tells you to continue (they press ▶ Resume), or call browser_ask_user to ask what to do.',
);

// Settings (popup): windowMode 'separate' = agents get their own Chrome window (same profile, so
// the same logged-in sessions); 'current' = agent tab groups open in the user's focused window.
const settings = { windowMode: 'separate' };
chrome.storage.local.get('settings').then((r) => Object.assign(settings, r.settings || {})).catch(() => {});
let agentWindowId = null;
chrome.windows.onRemoved.addListener((id) => { if (id === agentWindowId) agentWindowId = null; });
// The user's own window for 'current' mode. getLastFocused() alone is not enough: Chrome activates
// the agent window whenever a page there opens a foreground tab (target=_blank).
let userWindowId = null;
chrome.windows.onFocusChanged.addListener((id) => {
  if (id !== chrome.windows.WINDOW_ID_NONE && id !== agentWindowId) userWindowId = id;
}, { windowTypes: ['normal'] });

async function userWindow() {
  if (userWindowId != null) {
    const w = await chrome.windows.get(userWindowId).catch(() => null);
    if (w) return w;
  }
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (last && last.id !== agentWindowId) return last;
  const all = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  return all.find((w) => w.id !== agentWindowId) ?? null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- native connection ----------------

let port = null;
let lastError = '';
let colorCursor = 0;
const sessions = new Map(); // session id -> { id, agent, color, groupId, tabs:Set, current, cursor:Map, teach }

function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (e) {
    lastError = String(e?.message || e);
    port = null;
    return;
  }
  lastError = '';
  port.onMessage.addListener(onHubMessage);
  port.onDisconnect.addListener(() => {
    lastError = chrome.runtime.lastError?.message || 'hub disconnected';
    port = null;
    for (const s of sessions.values()) releaseSession(s).catch(() => {});
    sessions.clear();
    setTimeout(connect, 3000);
  });
}

function send(msg) {
  if (port) port.postMessage(msg);
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create('agent-cursor-keepalive', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => connect());
connect();

async function onHubMessage(msg) {
  if (msg.type === 'hub-busy') {
    lastError = 'Another Chrome profile already owns the Agent Cursor hub.';
    return;
  }
  if (msg.type === 'session-open') {
    const color = GROUP_COLORS[colorCursor++ % GROUP_COLORS.length];
    sessions.set(msg.session, {
      id: msg.session, agent: msg.agent, color, groupId: null,
      tabs: new Set(), current: null, cursor: new Map(), teach: null,
      paused: false, ask: null, windowMode: msg.options?.windowMode || null,
      openedSeq: 0, lastOpened: null,
    });
    return;
  }
  if (msg.type === 'session-close') {
    const s = sessions.get(msg.session);
    sessions.delete(msg.session);
    if (s) releaseSession(s).catch(() => {});
    return;
  }
  if (msg.type === 'req') {
    const s = sessions.get(msg.session);
    try {
      if (!s) throw new Error('Unknown session');
      const handler = HANDLERS[msg.method];
      if (!handler) throw new Error(`Unknown method ${msg.method}`);
      if (s.teach?.recording && !['teach', 'tabs', 'info', 'console', 'network_requests', 'network_request'].includes(msg.method)) {
        throw new Error('The user is recording a teach session in this tab. Wait until they press ■ Stop (or call agent_cursor_teach action=stop).');
      }
      const listOnly = msg.method === 'tabs' && (msg.params?.action || 'list') === 'list';
      if (s.paused && !ALLOWED_WHILE_PAUSED.has(msg.method) && !listOnly) throw pausedError(s);
      if (s.ask && !ALLOWED_WHILE_PAUSED.has(msg.method) && !listOnly) {
        throw new Error('Waiting for the user to answer browser_ask_user; do not act until they reply.');
      }
      const result = await handler(s, msg.params || {});
      send({ type: 'res', session: msg.session, id: msg.id, result });
    } catch (e) {
      send({ type: 'res', session: msg.session, id: msg.id, error: String(e?.message || e) });
    }
  }
}

// Popup status.
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'status') {
    reply({
      connected: !!port,
      error: lastError,
      windowMode: settings.windowMode,
      sessions: [...sessions.values()].map((s) => ({
        id: s.id, agent: s.agent, color: s.color, tabs: s.tabs.size, teaching: !!s.teach?.recording,
        paused: s.paused, asking: !!s.ask,
      })),
    });
  } else if (msg?.type === 'reconnect') {
    connect();
    reply({ ok: true });
  } else if (msg?.type === 'pause') {
    const s = sessions.get(msg.session);
    if (s) setPaused(s, !!msg.paused);
    reply({ ok: !!s });
  } else if (msg?.type === 'setWindowMode') {
    settings.windowMode = msg.mode === 'current' ? 'current' : 'separate';
    chrome.storage.local.set({ settings });
    reply({ ok: true });
  }
  return false;
});

// Keyboard shortcut (chrome://extensions/shortcuts): pause every agent, or resume them all.
chrome.commands.onCommand.addListener((cmd) => {
  if (cmd !== 'toggle-pause') return;
  const all = [...sessions.values()];
  const pause = all.some((s) => !s.paused);
  for (const s of all) setPaused(s, pause);
});

// ---------------- pause / take over ----------------

function setPaused(s, paused) {
  if (s.paused === paused) return;
  s.paused = paused;
  updateGroup(s);
  for (const tabId of s.tabs) {
    if (attached.has(tabId)) {
      evalFn(tabId, (a) => window.__agentCursor?.setPaused(a.p), { p: paused }).catch(() => {});
    }
  }
}

function sessionForTab(tabId) {
  for (const s of sessions.values()) if (s.tabs.has(tabId)) return s;
  return null;
}

// Messages from our on-page UI (pause pill, ask banner) via the __agentCursorUser binding.
function onUserEvent(tabId, payload) {
  const s = sessionForTab(tabId);
  if (!s) return;
  let evt;
  try { evt = JSON.parse(payload); } catch { return; }
  if (evt.type === 'pause') setPaused(s, true);
  else if (evt.type === 'resume') setPaused(s, false);
  else if (evt.type === 'answer' && s.ask && s.ask.id === evt.id) {
    s.ask.resolve({ answered: true, ok: !!evt.ok, text: String(evt.text || '').slice(0, 4000) });
  }
}

chrome.notifications.onClicked.addListener(async (id) => {
  const s = [...sessions.values()].find((x) => `ask-${x.id}` === id);
  const tabId = s?.ask?.tabId;
  if (tabId == null) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  chrome.notifications.clear(id);
});

// ---------------- tabs & groups ----------------

chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  tabState.delete(tabId);
  for (const s of sessions.values()) {
    if (s.tabs.delete(tabId) && s.current === tabId) s.current = [...s.tabs].pop() ?? null;
    s.cursor.delete(tabId);
    if (s.teach?.tabId === tabId && s.teach.recording) finishTeach(s, 'tab closed');
    if (s.ask?.tabId === tabId) s.ask.resolve({ answered: false, tabClosed: true });
  }
});

// Tabs the page opens itself (target=_blank links, window.open) belong to the agent that owns
// the opener tab: track them and keep them inside the agent's tab group.
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.openerTabId == null) return;
  for (const s of sessions.values()) {
    if (s.tabs.has(tab.openerTabId)) { adoptTab(s, tab).catch(() => {}); return; }
  }
});

async function adoptTab(s, tab) {
  if (s.tabs.has(tab.id)) return;
  s.tabs.add(tab.id);
  s.lastOpened = { tabId: tab.id, openerTabId: tab.openerTabId, seq: ++s.openedSeq };
  const group = await groupAlive(s.groupId);
  // Only normal-window tabs can be grouped; popup windows from window.open(features) stay tracked.
  if (group && tab.groupId !== group.id && tab.windowId === group.windowId) {
    await chrome.tabs.group({ tabIds: [tab.id], groupId: group.id }).catch(() => {});
  }
}

// If `fromTabId` opened a new tab since `sinceSeq`, make it the agent's current tab and wait for it
// to load. Returns the new tab id, or null.
async function followOpenedTab(s, fromTabId, sinceSeq) {
  const o = s.lastOpened;
  if (!o || o.seq <= sinceSeq || o.openerTabId !== fromTabId) return null;
  const tab = await chrome.tabs.get(o.tabId).catch(() => null);
  if (!tab) return null;
  s.current = tab.id;
  if (!tab.active) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  await settle(tab.id);
  return tab.id;
}

async function agentTabIndex(s, tabId) {
  const tabs = [];
  for (const id of s.tabs) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (t) tabs.push(t);
  }
  tabs.sort((a, b) => a.index - b.index);
  return tabs.findIndex((t) => t.id === tabId);
}

// Result of an action that may have opened a new tab: report on (and switch to) the new tab.
async function actionResult(s, tabId, sinceSeq, message) {
  const opened = await followOpenedTab(s, tabId, sinceSeq);
  if (opened == null) return pageInfo(tabId, message);
  const i = await agentTabIndex(s, opened);
  return pageInfo(opened, `${message}\nThis opened a new tab [${i}]; the agent now works in it (browser_tabs select to go back).`);
}

async function groupAlive(groupId) {
  if (groupId == null) return null;
  try { return await chrome.tabGroups.get(groupId); } catch { return null; }
}

function groupTitle(s) {
  const sameName = [...sessions.values()].filter((o) => o.agent === s.agent);
  const n = sameName.indexOf(s);
  const prefix = s.ask ? '❓ ' : s.paused ? '⏸ ' : '';
  return `${prefix}Agent · ${s.agent}${n > 0 ? ` #${n + 1}` : ''}`;
}

async function updateGroup(s) {
  if (await groupAlive(s.groupId)) {
    await chrome.tabGroups.update(s.groupId, { title: groupTitle(s) }).catch(() => {});
  }
}

async function newAgentTab(s, url = 'about:blank') {
  const group = await groupAlive(s.groupId);
  let windowId = group?.windowId;
  let tab = null;
  if (windowId == null) {
    const mode = s.windowMode || settings.windowMode;
    if (mode === 'separate') {
      // One shared agent window (same profile => same cookies / logged-in sessions); each agent
      // keeps its own tab group inside it, and the user's own window is never taken over.
      const existing = agentWindowId != null ? await chrome.windows.get(agentWindowId).catch(() => null) : null;
      if (existing) {
        windowId = existing.id;
      } else {
        const win = await chrome.windows.create({ url, focused: false, type: 'normal' });
        agentWindowId = windowId = win.id;
        tab = win.tabs[0];
      }
    } else {
      const win = await userWindow();
      windowId = win?.id ?? (await chrome.windows.create({ focused: false })).id;
    }
  }
  if (!tab) tab = await chrome.tabs.create({ windowId, url, active: true });
  if (group) {
    await chrome.tabs.group({ tabIds: [tab.id], groupId: group.id });
  } else {
    s.groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId } });
    await chrome.tabGroups.update(s.groupId, { title: groupTitle(s), color: s.color, collapsed: false });
  }
  s.tabs.add(tab.id);
  s.current = tab.id;
  return tab.id;
}

async function currentTab(s) {
  if (s.current != null) {
    try { await chrome.tabs.get(s.current); return s.current; } catch { s.tabs.delete(s.current); }
  }
  return newAgentTab(s);
}

async function focusTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) await chrome.tabs.update(tabId, { active: true });
}

// Resolves once the tab finished loading a real document. When `url` is given, the initial
// about:blank load of a freshly created tab is ignored.
function waitForLoad(tabId, { timeout = 30000, needLoadingWithin = 1500, url } = {}) {
  const wantsReal = url && !url.startsWith('about:');
  return new Promise((resolve) => {
    let sawLoading = false;
    const waiters = st(tabId).dialogWaiters;
    const done = () => {
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(t1); clearTimeout(t2);
      const i = waiters.indexOf(done);
      if (i >= 0) waiters.splice(i, 1);
      resolve();
    };
    const isReal = (tab) => !wantsReal || (tab?.url && !tab.url.startsWith('about:'));
    const listener = (id, info, tab) => {
      if (id !== tabId) return;
      if (info.status === 'loading' && isReal(tab)) sawLoading = true;
      if (info.status === 'complete' && sawLoading && isReal(tab)) done();
    };
    chrome.tabs.onUpdated.addListener(listener);
    const t1 = setTimeout(async () => {
      if (sawLoading) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || (tab.status === 'complete' && isReal(tab))) done();
      else sawLoading = true;
    }, needLoadingWithin);
    const t2 = setTimeout(done, timeout);
    // A JS dialog blocks the load event; stop waiting so the agent can handle it.
    waiters.push(done);
  });
}

// ---------------- per-tab CDP state (dialogs, console, network) ----------------

const attached = new Set();
const tabState = new Map();
function st(tabId) {
  let t = tabState.get(tabId);
  if (!t) {
    t = {
      dialog: null, dialogWaiters: [], console: [], network: [], netById: new Map(), netSeq: 0, navSeq: 0,
      mainFrameId: null, fileChooser: null, dragData: null, inflight: new Map(),
    };
    tabState.set(tabId, t);
  }
  return t;
}

chrome.debugger.onDetach.addListener((src) => attached.delete(src.tabId));

chrome.debugger.onEvent.addListener((src, method, params) => {
  const tabId = src.tabId;
  if (tabId == null) return;
  const t = st(tabId);
  switch (method) {
    case 'Page.javascriptDialogOpening':
      t.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt, url: params.url };
      for (const w of t.dialogWaiters.splice(0)) w();
      break;
    case 'Page.javascriptDialogClosed':
      t.dialog = null;
      break;
    case 'Page.frameNavigated':
      if (!params.frame.parentId) t.mainFrameId = params.frame.id;
      break;
    case 'Page.fileChooserOpened':
      t.fileChooser = params;
      break;
    case 'Input.dragIntercepted':
      t.dragData = params.data;
      break;
    case 'Runtime.consoleAPICalled': {
      const text = (params.args || []).map((a) => a.value !== undefined
        ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value))
        : a.unserializableValue ?? a.description ?? a.type).join(' ');
      const frame = params.stackTrace?.callFrames?.[0];
      pushConsole(t, { level: params.type, text, where: frame ? `${frame.url}:${frame.lineNumber + 1}` : '' });
      break;
    }
    case 'Runtime.exceptionThrown': {
      const d = params.exceptionDetails;
      pushConsole(t, { level: 'error', text: d.exception?.description || d.text, where: d.url ? `${d.url}:${d.lineNumber + 1}` : '' });
      break;
    }
    case 'Log.entryAdded':
      pushConsole(t, { level: params.entry.level, text: params.entry.text, where: params.entry.url || '' });
      break;
    case 'Runtime.bindingCalled':
      if (params.name === '__agentCursorRecord') onRecorderEvent(tabId, params.payload);
      else if (params.name === '__agentCursorUser') onUserEvent(tabId, params.payload);
      break;
    case 'Network.requestWillBeSent': {
      if (params.type === 'Document' && (!t.mainFrameId || params.frameId === t.mainFrameId) && params.requestId === params.loaderId) {
        t.navSeq++;
        t.inflight.clear(); // the previous document's requests are cancelled
      }
      if (!params.redirectResponse) t.inflight.set(params.requestId, { t: Date.now(), type: params.type || 'Other' });
      let e = t.netById.get(params.requestId);
      if (e && params.redirectResponse) {
        e.status = params.redirectResponse.status;
        e.finished = true;
        e = null; // redirect: new entry for the next hop
      }
      if (!e) {
        e = { index: ++t.netSeq, requestId: params.requestId, navSeq: t.navSeq };
        t.network.push(e);
        if (t.network.length > MAX_NETWORK) {
          const old = t.network.shift();
          if (t.netById.get(old.requestId) === old) t.netById.delete(old.requestId);
        }
        t.netById.set(params.requestId, e);
      }
      Object.assign(e, {
        method: params.request.method, url: params.request.url, type: params.type || 'Other',
        requestHeaders: params.request.headers, postData: params.request.postData,
        hasPostData: params.request.hasPostData, time: params.wallTime,
      });
      break;
    }
    case 'Network.responseReceived': {
      const e = t.netById.get(params.requestId);
      if (e) Object.assign(e, {
        status: params.response.status, statusText: params.response.statusText,
        mimeType: params.response.mimeType, responseHeaders: params.response.headers,
        fromCache: params.response.fromDiskCache || params.response.fromServiceWorker, remote: params.response.remoteIPAddress,
      });
      break;
    }
    case 'Network.loadingFinished': {
      const e = t.netById.get(params.requestId);
      if (e) { e.finished = true; e.size = params.encodedDataLength; }
      t.inflight.delete(params.requestId);
      break;
    }
    case 'Network.loadingFailed': {
      const e = t.netById.get(params.requestId);
      if (e) { e.finished = true; e.failed = params.errorText || (params.canceled ? 'canceled' : 'failed'); }
      t.inflight.delete(params.requestId);
      break;
    }
  }
});

function pushConsole(t, m) {
  t.console.push({ ...m, time: Date.now() });
  if (t.console.length > MAX_CONSOLE) t.console.shift();
}

async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const m = String(e?.message || e);
    if (!/already attached/i.test(m)) {
      throw new Error(`Cannot control this tab (${m}). chrome:// pages and the Web Store are off-limits.`);
    }
  }
  attached.add(tabId);
  const send = (m, p) => chrome.debugger.sendCommand({ tabId }, m, p).catch(() => {});
  await Promise.all([send('Page.enable'), send('Runtime.enable'), send('Network.enable'), send('Log.enable')]);
  // Our on-page UI talks back through this binding; focus emulation keeps pages "focused" while the
  // agent window sits behind the user's window.
  await Promise.all([
    send('Runtime.addBinding', { name: '__agentCursorUser' }),
    send('Emulation.setFocusEmulationEnabled', { enabled: true }),
  ]);
  const tree = await chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree').catch(() => null);
  if (tree) st(tabId).mainFrameId = tree.frameTree.frame.id;
}

class DialogOpen extends Error {}

// Sends a CDP command. Rejects early if a JS dialog opens meanwhile (the page is then frozen).
async function cdp(tabId, method, params = {}, timeoutMs = 15000) {
  await attach(tabId);
  const t = st(tabId);
  let timer, onDialog;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(
      `${method} timed out. Chrome pauses hidden windows — make sure the Chrome window is visible (not minimized).`,
    )), timeoutMs);
  });
  const dialog = new Promise((_, rej) => {
    onDialog = () => rej(new DialogOpen('dialog'));
    if (t.dialog && method !== 'Page.handleJavaScriptDialog') onDialog();
    else t.dialogWaiters.push(onDialog);
  });
  dialog.catch(() => {});
  try {
    const races = [chrome.debugger.sendCommand({ tabId }, method, params), timeout];
    if (method !== 'Page.handleJavaScriptDialog') races.push(dialog);
    return await Promise.race(races);
  } finally {
    clearTimeout(timer);
    const i = t.dialogWaiters.indexOf(onDialog);
    if (i >= 0) t.dialogWaiters.splice(i, 1);
  }
}

const LIB_SRC = `(${installLib.toString()})();`;

async function evalFn(tabId, fn, arg) {
  const expression = `${LIB_SRC}(${fn.toString()})(${JSON.stringify(arg ?? {})})`;
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await cdp(tabId, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      }
      return r.result?.value;
    } catch (e) {
      if (e instanceof DialogOpen) throw e;
      const m = String(e?.message || e);
      if (attempt < 3 && /context|destroyed|navigat|Cannot find/i.test(m)) { await sleep(400); continue; }
      throw e;
    }
  }
}

async function evalExpression(tabId, expression) {
  const r = await cdp(tabId, 'Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true, replMode: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}

function assertNoDialog(tabId) {
  const d = st(tabId).dialog;
  if (d) throw new Error(`A ${d.type} dialog is open: "${d.message}". Use browser_handle_dialog first.`);
}

// ---------------- cursor ----------------

async function ensureCursor(s, tabId) {
  const pos = s.cursor.get(tabId) || { x: 80, y: 80 };
  await evalFn(tabId, installCursor, { label: s.agent, color: COLOR_HEX[s.color], x: pos.x, y: pos.y, paused: s.paused });
}

async function moveCursor(s, tabId, x, y) {
  await ensureCursor(s, tabId);
  const dur = await evalFn(tabId, (a) => window.__agentCursor.moveTo(a.x, a.y), { x, y });
  s.cursor.set(tabId, { x, y });
  await sleep((dur || 300) + 80);
}

const ripple = (tabId) => evalFn(tabId, () => window.__agentCursor?.click()).catch(() => {});

async function locate(tabId, ref, scroll = true) {
  const r = await evalFn(tabId, locateRef, { ref, scroll });
  if (r?.error) throw new Error(r.error);
  await sleep(60); // let instant scroll settle
  return r;
}

const BUTTON_MASK = { left: 1, right: 2, middle: 4 };

async function mouseClick(s, tabId, x, y, { button = 'left', clickCount = 1 } = {}) {
  await moveCursor(s, tabId, x, y);
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  ripple(tabId);
  for (let i = 1; i <= clickCount; i++) {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: BUTTON_MASK[button], clickCount: i });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: i });
  }
}

// ---------------- keyboard ----------------

const KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'],
  Delete: [46, 'Delete'], ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'],
  ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'], Home: [36, 'Home'], End: [35, 'End'],
  PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'], Space: [32, 'Space', ' '],
};
const MODS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Command: 4, Win: 4, Shift: 8, ControlOrMeta: 4 };
// ControlOrMeta = Cmd on macOS, Ctrl elsewhere (same as Playwright).
chrome.runtime.getPlatformInfo((p) => { if (p.os !== 'mac') MODS.ControlOrMeta = 2; });

async function pressKey(tabId, combo) {
  const parts = combo.split('+');
  const keyName = parts.pop() || '+';
  let modifiers = 0;
  for (const p of parts) {
    if (!(p in MODS)) throw new Error(`Unknown modifier ${p}`);
    modifiers |= MODS[p];
  }
  let key, code, keyCode, text;
  if (KEYS[keyName]) {
    [keyCode, code, text] = KEYS[keyName];
    key = keyName === 'Space' ? ' ' : keyName;
  } else if (/^F([1-9]|1[0-2])$/.test(keyName)) {
    key = code = keyName;
    keyCode = 111 + Number(keyName.slice(1));
  } else if (keyName.length === 1) {
    key = keyName;
    const up = keyName.toUpperCase();
    keyCode = up.charCodeAt(0);
    code = /[A-Z]/.test(up) ? `Key${up}` : /[0-9]/.test(up) ? `Digit${up}` : '';
    text = keyName;
  } else {
    throw new Error(`Unsupported key "${keyName}"`);
  }
  const typesText = text && !(modifiers & (2 | 4));
  const commands = [];
  const k = key.toLowerCase();
  if (modifiers & (2 | 4)) {
    if (k === 'a') commands.push('selectAll');
    if (k === 'c') commands.push('copy');
    if (k === 'v') commands.push('paste');
    if (k === 'x') commands.push('cut');
    if (k === 'z') commands.push(modifiers & 8 ? 'redo' : 'undo');
  }
  await cdp(tabId, 'Input.dispatchKeyEvent', {
    type: typesText ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers,
    text: typesText ? text : undefined, unmodifiedText: typesText ? text : undefined, commands,
  });
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers });
}

// ---------------- results ----------------

async function pageInfo(tabId, message) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const d = st(tabId).dialog;
  if (d) message += `\nA ${d.type} dialog opened: "${d.message}". Use browser_handle_dialog.`;
  return { message, title: tab?.title, url: tab?.url };
}

// Request types that never block "idle": streaming / fire-and-forget / decorative.
const IDLE_IGNORED = new Set(['WebSocket', 'EventSource', 'Ping', 'Image', 'Media', 'Font', 'Manifest',
  'CSPViolationReport', 'Prefetch', 'Preflight', 'SignedExchange', 'Other']);

// Resolves when no relevant request has been in flight for idleMs. Requests pending for more than
// 8s (long-polling, analytics streams) are not waited for.
async function waitNetworkIdle(tabId, { idleMs = 400, timeout = 4000 } = {}) {
  const t = st(tabId);
  const start = Date.now();
  let quietSince = null;
  while (Date.now() - start < timeout) {
    if (t.dialog) return false;
    const now = Date.now();
    let busy = 0;
    for (const r of t.inflight.values()) if (!IDLE_IGNORED.has(r.type) && now - r.t < 8000) busy++;
    if (busy === 0) {
      quietSince ??= now;
      if (now - quietSince >= idleMs) return true;
    } else {
      quietSince = null;
    }
    await sleep(100);
  }
  return false;
}

// After an action: wait for navigation, then network idle, then the DOM to stop changing.
async function settle(tabId, { networkTimeout = 4000 } = {}) {
  await sleep(150);
  if (st(tabId).dialog) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab?.status === 'loading') await waitForLoad(tabId, { timeout: 15000, needLoadingWithin: 0 });
  if (st(tabId).dialog) return;
  await waitNetworkIdle(tabId, { timeout: networkTimeout });
  if (st(tabId).dialog) return;
  await evalFn(tabId, waitDomQuiet, { quietMs: 200, timeout: 1500 }).catch(() => {});
}

async function snapshot(s, tabId, params = {}) {
  const d = st(tabId).dialog;
  if (d) {
    const tab = await chrome.tabs.get(tabId);
    return { url: tab.url, title: tab.title, elements: [], text: '', dialog: `${d.type}: "${d.message}" — use browser_handle_dialog` };
  }
  let snap;
  if (params.mode !== 'dom') {
    try { snap = await ariaSnapshot(tabId, params); } catch (e) { snap = null; params = { ...params, fallback: String(e?.message || e) }; }
  }
  if (!snap) {
    snap = await evalFn(tabId, snapshotPage, params);
    if (params.fallback) snap.note = `accessibility tree unavailable (${params.fallback}); DOM snapshot shown`;
  }
  ensureCursor(s, tabId).catch(() => {});
  return snap;
}

// ---------------- accessibility-tree snapshot ----------------

const AX_INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox',
  'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem',
  'MenuListOption', 'scrollbar', 'gridcell', 'columnheader', 'rowheader']);
const AX_FLATTEN = new Set(['generic', 'none', 'presentation', 'GenericContainer', 'Section', 'LayoutTable',
  'LayoutTableRow', 'LayoutTableCell', 'Pre', 'Div', 'Unknown', 'LabelText', 'label']);
const AX_DROP = new Set(['InlineTextBox', 'LineBreak', 'ListMarker']);
const AX_NAME_FROM_CONTENT = new Set(['button', 'link', 'heading', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'option', 'MenuListOption', 'checkbox', 'radio', 'switch', 'treeitem', 'cell', 'gridcell', 'columnheader', 'rowheader',
  'label', 'legend', 'caption', 'figcaption', 'image', 'img', 'tooltip', 'DisclosureTriangle', 'summary']);
const AX_VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'listbox']);
const NO_REF_FOCUSABLE = new Set(['RootWebArea', 'WebArea', 'Iframe', 'document', 'IframePresentational']);

async function ariaSnapshot(tabId, params) {
  const maxLines = params.maxElements ?? 400;
  const maxChars = params.maxText ?? 15000;
  await evalFn(tabId, () => true); // makes sure __agentLib exists for ref registration
  const { nodes } = await cdp(tabId, 'Accessibility.getFullAXTree', {}, 20000);
  if (!nodes?.length) throw new Error('empty accessibility tree');
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId) || nodes[0];
  const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const prop = (n, k) => n.properties?.find((p) => p.name === k)?.value?.value;

  function build(n) {
    if (!n) return [];
    const role = n.role?.value || '';
    const kids = () => (n.childIds || []).flatMap((id) => build(byId.get(id)));
    if (AX_DROP.has(role)) return [];
    if (role === 'StaticText') {
      const t = clip(n.name?.value, 300);
      return t ? [{ text: t }] : [];
    }
    const name = clip(n.name?.value, 120);
    if (n.ignored || (AX_FLATTEN.has(role) && !name) || role === 'RootWebArea') return kids();
    const item = { role, name, backend: n.backendDOMNodeId, props: {} };
    for (const k of ['checked', 'disabled', 'expanded', 'selected', 'level', 'required', 'focused', 'pressed', 'invalid']) {
      const v = prop(n, k);
      if (v !== undefined && v !== false && v !== 'false') item.props[k] = v;
    }
    if (prop(n, 'checked') === 'false') item.props.checked = 'false';
    const value = n.value?.value;
    if (AX_VALUE_ROLES.has(role) && value !== undefined && value !== '') item.value = clip(value, 120);
    const focusable = prop(n, 'focusable') === true;
    item.wantsRef = AX_INTERACTIVE.has(role) || (focusable && !NO_REF_FOCUSABLE.has(role));
    let children = role === 'combobox' ? [] : kids(); // native <select> options are noise; use select_option
    if (AX_NAME_FROM_CONTENT.has(role) && name) children = children.filter((c) => !c.text);
    item.children = tidy(children);
    return [item];
  }
  // Merge adjacent text runs and drop text that only repeats a neighbouring control's name
  // (e.g. the text of a <label> wrapping its input).
  function tidy(list) {
    const kept = list.filter((c, i) => !(c.text && [list[i - 1], list[i + 1]].some((nb) => nb && !nb.text && nb.name &&
      (nb.name === c.text || nb.name.startsWith(c.text)))));
    const out = [];
    for (const c of kept) {
      const last = out[out.length - 1];
      if (c.text && last?.text) last.text = clip(`${last.text} ${c.text}`, 400);
      else out.push(c.text ? { ...c } : c);
    }
    return out;
  }
  const items = tidy(build(root));

  // Register refs for interactive nodes in one batch: resolve DOM nodes, then a single page call.
  const need = [];
  (function walk(list) { for (const it of list) { if (it.wantsRef && it.backend) need.push(it); if (it.children) walk(it.children); } })(items);
  const info = new Map();
  for (let i = 0; i < need.length; i += 150) {
    const chunk = need.slice(i, i + 150);
    const objs = await Promise.all(chunk.map((it) => cdp(tabId, 'DOM.resolveNode', { backendNodeId: it.backend, objectGroup: 'agent-snap' })
      .then((r) => r.object?.objectId).catch(() => null)));
    const pairs = chunk.map((it, k) => [it, objs[k]]).filter(([, o]) => o);
    if (!pairs.length) continue;
    const r = await cdp(tabId, 'Runtime.callFunctionOn', {
      objectId: pairs[0][1],
      functionDeclaration: `function (...els) {
        const L = window.__agentLib;
        return els.map((e) => {
          if (!e || e.nodeType !== 1) return null;
          const b = e.getBoundingClientRect();
          return [L.refFor(e), e.tagName === 'A' && e.href && !e.href.startsWith('javascript:') ? e.href.slice(0, 120) : '',
            b.bottom < 0 || b.top > innerHeight || b.right < 0 || b.left > innerWidth, (e.type || '') === 'password'];
        });
      }`,
      arguments: pairs.map(([, o]) => ({ objectId: o })),
      returnByValue: true,
    });
    (r.result?.value || []).forEach((v, k) => { if (v) info.set(pairs[k][0], v); });
  }
  cdp(tabId, 'Runtime.releaseObjectGroup', { objectGroup: 'agent-snap' }).catch(() => {});

  const lines = [];
  let chars = 0, truncated = false, refs = 0;
  const push = (l) => {
    if (lines.length >= maxLines || chars + l.length > maxChars) { truncated = true; return false; }
    lines.push(l); chars += l.length + 1; return true;
  };
  function print(list, depth) {
    for (const it of list) {
      if (truncated) return;
      const ind = '  '.repeat(depth);
      if (it.text) { push(`${ind}- text: ${it.text}`); continue; }
      let l = `${ind}- ${it.role}${it.name ? ` "${it.name}"` : ''}`;
      const v = info.get(it);
      if (v) { l += ` [ref=${v[0]}]`; refs++; }
      const p = it.props;
      if (p.checked !== undefined) l += p.checked === 'mixed' ? ' [mixed]' : p.checked === 'false' ? ' [unchecked]' : ' [checked]';
      if (p.pressed !== undefined) l += ' [pressed]';
      if (p.selected) l += ' [selected]';
      if (p.expanded !== undefined) l += ' [expanded]';
      if (p.disabled) l += ' [disabled]';
      if (p.required) l += ' [required]';
      if (p.invalid && p.invalid !== 'false') l += ' [invalid]';
      if (p.focused) l += ' [focused]';
      if (p.level) l += ` [level=${p.level}]`;
      if (it.value !== undefined && !(v && v[3])) l += ` value="${it.value}"`;
      if (v && v[1]) l += ` -> ${v[1]}`;
      if (v && v[2]) l += ' (offscreen)';
      const kids = it.children || [];
      if (kids.length === 1 && kids[0].text) { push(`${l}: ${kids[0].text}`); continue; }
      if (!push(kids.length ? `${l}:` : l)) return;
      print(kids, depth + 1);
    }
  }
  print(items, 0);
  const tab = await chrome.tabs.get(tabId);
  return { mode: 'aria', url: tab.url, title: tab.title, tree: lines.join('\n'), refs, truncated };
}

function checkUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error(`Invalid URL: ${url}`); }
  if (!['http:', 'https:', 'about:', 'file:'].includes(u.protocol)) {
    throw new Error(`Only http(s), file and about: URLs are allowed (got ${u.protocol})`);
  }
  return u.href;
}

// Wrap an action so a dialog opened mid-action is reported instead of failing.
async function act(tabId, fn) {
  assertNoDialog(tabId);
  try {
    return await fn();
  } catch (e) {
    if (e instanceof DialogOpen) return pageInfo(tabId, 'Action triggered a dialog.');
    throw e;
  }
}

async function objectIdForRef(tabId, ref) {
  const r = await cdp(tabId, 'Runtime.evaluate', {
    expression: `${LIB_SRC}window.__agentLib.get(${JSON.stringify(ref)})`, returnByValue: false,
  });
  if (!r.result?.objectId) throw new Error(`Ref ${ref} not found or stale. Take a new browser_snapshot.`);
  return r.result.objectId;
}

// ---------------- method handlers ----------------

const HANDLERS = {
  async navigate(s, { url, newTab }) {
    const href = checkUrl(url);
    let tabId;
    if (newTab || s.current == null) {
      tabId = await newAgentTab(s, href);
      await waitForLoad(tabId, { url: href });
    } else {
      tabId = await currentTab(s);
      assertNoDialog(tabId);
      const loaded = waitForLoad(tabId, { url: href });
      await chrome.tabs.update(tabId, { url: href });
      await loaded;
    }
    await attach(tabId).catch(() => {});
    await settle(tabId);
    return snapshot(s, tabId);
  },

  async back(s) {
    const tabId = await currentTab(s);
    assertNoDialog(tabId);
    const loaded = waitForLoad(tabId, { timeout: 15000 });
    await chrome.tabs.goBack(tabId).catch(() => { throw new Error('No previous page in this agent tab.'); });
    await loaded;
    await settle(tabId);
    return snapshot(s, tabId);
  },

  async info(s) {
    const tabId = await currentTab(s);
    return pageInfo(tabId, 'OK');
  },

  async snapshot(s, params) {
    return snapshot(s, await currentTab(s), params);
  },

  async find(s, params) {
    const tabId = await currentTab(s);
    assertNoDialog(tabId);
    return evalFn(tabId, findInPage, params);
  },

  async resolve(s, { chain, nth, timeout = 10, state = 'visible' }) {
    const tabId = await currentTab(s);
    assertNoDialog(tabId);
    const deadline = Date.now() + timeout * 1000;
    for (;;) {
      const r = await evalFn(tabId, resolveLocator, { chain, nth });
      const ok = state === 'attached' ? r.ref : state === 'detached' ? !r.ref : state === 'hidden' ? (!r.ref || !r.visible) : (r.ref && r.visible);
      if (ok || timeout === 0) return r;
      if (Date.now() > deadline) return { ...r, timedOut: true };
      await sleep(250);
    }
  },

  async read(s, params) {
    const tabId = await currentTab(s);
    assertNoDialog(tabId);
    const r = await evalFn(tabId, readElement, params);
    if (r?.error) throw new Error(r.error);
    return r.value;
  },

  async click(s, { ref, doubleClick, button }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      const { x, y } = await locate(tabId, ref);
      const seq = s.openedSeq;
      await mouseClick(s, tabId, x, y, { button: button || 'left', clickCount: doubleClick ? 2 : 1 });
      await settle(tabId);
      return actionResult(s, tabId, seq, `Clicked ${ref}`);
    });
  },

  async hover(s, { ref }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      const { x, y } = await locate(tabId, ref);
      await moveCursor(s, tabId, x, y);
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      return pageInfo(tabId, `Hovering ${ref}`);
    });
  },

  async type(s, { ref, text, clear = true, submit, slowly }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      if (ref) {
        const { x, y } = await locate(tabId, ref);
        await mouseClick(s, tabId, x, y);
        const r = await evalFn(tabId, prepareTyping, { ref, clear });
        if (r?.error) throw new Error(r.error);
      }
      if (slowly) {
        for (const ch of text) { await pressKey(tabId, ch === ' ' ? 'Space' : ch); await sleep(30); }
      } else {
        await cdp(tabId, 'Input.insertText', { text });
      }
      if (submit) {
        await pressKey(tabId, 'Enter');
        await settle(tabId);
      }
      return pageInfo(tabId, `Typed ${text.length} chars${ref ? ` into ${ref}` : ''}${submit ? ' and pressed Enter' : ''}`);
    });
  },

  async set_checked(s, { ref, checked }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      const info = await locate(tabId, ref);
      const cur = await evalFn(tabId, checkedState, { ref });
      if (cur?.error) throw new Error(cur.error);
      if (cur.checked !== checked) await mouseClick(s, tabId, info.x, info.y);
      else await moveCursor(s, tabId, info.x, info.y);
      return pageInfo(tabId, `${ref} is ${checked ? 'checked' : 'unchecked'}`);
    });
  },

  async fill_form(s, { fields }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      const done = [];
      for (const f of fields) {
        const info = await locate(tabId, f.ref);
        if (info.tag === 'select') {
          await moveCursor(s, tabId, info.x, info.y);
          ripple(tabId);
          const r = await evalFn(tabId, selectOptions, { ref: f.ref, values: [f.value] });
          if (r?.error) throw new Error(`${f.ref}: ${r.error}`);
        } else if (info.type === 'checkbox' || info.type === 'radio') {
          const cur = await evalFn(tabId, checkedState, { ref: f.ref });
          if (cur.checked !== (f.value === 'true')) await mouseClick(s, tabId, info.x, info.y);
          else await moveCursor(s, tabId, info.x, info.y);
        } else {
          await mouseClick(s, tabId, info.x, info.y);
          await evalFn(tabId, prepareTyping, { ref: f.ref, clear: true });
          await cdp(tabId, 'Input.insertText', { text: f.value });
        }
        done.push(f.ref);
      }
      return pageInfo(tabId, `Filled ${done.join(', ')}`);
    });
  },

  async select_option(s, { ref, values }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      const { x, y } = await locate(tabId, ref);
      await moveCursor(s, tabId, x, y);
      ripple(tabId);
      const r = await evalFn(tabId, selectOptions, { ref, values });
      if (r?.error) throw new Error(r.error);
      return pageInfo(tabId, `Selected ${r.picked.join(', ')}`);
    });
  },

  async press_key(s, { key }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      const seq = s.openedSeq;
      await pressKey(tabId, key);
      await settle(tabId);
      return actionResult(s, tabId, seq, `Pressed ${key}`);
    });
  },

  async scroll(s, { direction = 'down', amount = 600, ref }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      if (ref) {
        const { x, y } = await locate(tabId, ref);
        await moveCursor(s, tabId, x, y);
        return pageInfo(tabId, `Scrolled ${ref} into view`);
      }
      const vp = await evalFn(tabId, () => ({ w: innerWidth, h: innerHeight }));
      const x = Math.round(vp.w / 2), y = Math.round(vp.h / 2);
      await moveCursor(s, tabId, x, y);
      const dx = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
      const dy = direction === 'up' ? -amount : direction === 'down' ? amount : 0;
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy });
      await sleep(250);
      return pageInfo(tabId, `Scrolled ${direction} ${amount}px`);
    });
  },

  async drag(s, { startRef, endRef }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      const a = await locate(tabId, startRef);
      const b = await locate(tabId, endRef, false);
      if (!b.inView) throw new Error(`${endRef} is outside the viewport while ${startRef} is in view; scroll or resize first.`);
      const t = st(tabId);
      t.dragData = null;
      await cdp(tabId, 'Input.setInterceptDrags', { enabled: true });
      try {
        await moveCursor(s, tabId, a.x, a.y);
        await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y });
        await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: 1, clickCount: 1 });
        const steps = 8;
        for (let i = 1; i <= steps; i++) {
          const x = Math.round(a.x + ((b.x - a.x) * i) / steps);
          const y = Math.round(a.y + ((b.y - a.y) * i) / steps);
          evalFn(tabId, (p) => window.__agentCursor?.moveTo(p.x, p.y, 60), { x, y }).catch(() => {});
          await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
          await sleep(60);
          if (t.dragData) break;
        }
        s.cursor.set(tabId, { x: b.x, y: b.y });
        if (t.dragData) {
          // Native HTML5 drag-and-drop: Chrome handed us the drag data; deliver it at the target.
          evalFn(tabId, (p) => window.__agentCursor?.moveTo(p.x, p.y, 200), { x: b.x, y: b.y }).catch(() => {});
          for (const type of ['dragEnter', 'dragOver', 'drop']) {
            await cdp(tabId, 'Input.dispatchDragEvent', { type, x: b.x, y: b.y, data: t.dragData });
          }
        }
        await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1 });
      } finally {
        await cdp(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
      }
      await settle(tabId);
      return pageInfo(tabId, `Dragged ${startRef} to ${endRef}${t.dragData ? ' (HTML5 drag-and-drop)' : ''}`);
    });
  },

  async drop(s, { ref, paths = [], data = {} }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      const { x, y } = await locate(tabId, ref);
      await moveCursor(s, tabId, x, y);
      ripple(tabId);
      const dragData = {
        items: Object.entries(data).map(([mimeType, value]) => ({ mimeType, data: String(value) })),
        files: paths,
        dragOperationsMask: 1 | 2 | 16,
      };
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await cdp(tabId, 'Input.dispatchDragEvent', { type, x, y, data: dragData });
      }
      await settle(tabId);
      return pageInfo(tabId, `Dropped ${paths.length} file(s)${Object.keys(data).length ? ` and ${Object.keys(data).join(', ')}` : ''} onto ${ref}`);
    });
  },

  async file_upload(s, { ref, paths }) {
    const tabId = await currentTab(s);
    return act(tabId, async () => {
      await focusTab(tabId);
      const info = await locate(tabId, ref);
      if (info.tag === 'input' && info.type === 'file') {
        await moveCursor(s, tabId, info.x, info.y);
        ripple(tabId);
        const objectId = await objectIdForRef(tabId, ref);
        await cdp(tabId, 'DOM.setFileInputFiles', { files: paths, objectId });
      } else {
        // A button that opens a file chooser: intercept the chooser and fill it.
        const t = st(tabId);
        t.fileChooser = null;
        await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
        try {
          await mouseClick(s, tabId, info.x, info.y);
          const deadline = Date.now() + 5000;
          while (!t.fileChooser && Date.now() < deadline) await sleep(100);
          if (!t.fileChooser) throw new Error(`Clicking ${ref} did not open a file chooser. Pass the <input type=file> ref instead.`);
          await cdp(tabId, 'DOM.setFileInputFiles', { files: paths, backendNodeId: t.fileChooser.backendNodeId });
        } finally {
          await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
        }
      }
      await settle(tabId);
      return pageInfo(tabId, `Uploaded ${paths.length} file(s) via ${ref}`);
    });
  },

  async handle_dialog(s, { accept, promptText }) {
    const tabId = await currentTab(s);
    const d = st(tabId).dialog;
    if (!d) throw new Error('No dialog is open.');
    await cdp(tabId, 'Page.handleJavaScriptDialog', { accept, promptText });
    st(tabId).dialog = null;
    await settle(tabId);
    return pageInfo(tabId, `${accept ? 'Accepted' : 'Dismissed'} ${d.type} "${d.message}"`);
  },

  async console(s, { level = 'all', clear }) {
    const tabId = await currentTab(s);
    await attach(tabId);
    const t = st(tabId);
    const order = { debug: 0, verbose: 0, log: 1, info: 1, table: 1, dir: 1, trace: 1, warning: 2, warn: 2, error: 3, assert: 3 };
    const min = { all: 0, info: 1, warning: 2, error: 3 }[level] ?? 0;
    const out = t.console.filter((m) => (order[m.level] ?? 1) >= min);
    if (clear) t.console = [];
    return out;
  },

  async network_requests(s, { includeStatic, filter, all }) {
    const tabId = await currentTab(s);
    await attach(tabId);
    const t = st(tabId);
    const STATIC = new Set(['Image', 'Stylesheet', 'Font', 'Media', 'Script', 'Manifest']);
    let re = null;
    if (filter) { try { re = new RegExp(filter, 'i'); } catch { re = null; } }
    return t.network
      .filter((e) => all || e.navSeq === t.navSeq)
      .filter((e) => includeStatic || !STATIC.has(e.type))
      .filter((e) => !filter || (re ? re.test(e.url) : e.url.includes(filter)))
      .map((e) => ({ index: e.index, method: e.method, url: e.url, type: e.type, status: e.status, failed: e.failed, mimeType: e.mimeType }));
  },

  async network_request(s, { index, body = true }) {
    const tabId = await currentTab(s);
    const e = st(tabId).network.find((x) => x.index === index);
    if (!e) throw new Error(`No request #${index} (list with browser_network_requests).`);
    const out = { ...e };
    delete out.navSeq;
    if (e.hasPostData && !e.postData) {
      out.postData = (await cdp(tabId, 'Network.getRequestPostData', { requestId: e.requestId }).catch(() => null))?.postData;
    }
    if (body && e.finished && !e.failed) {
      const r = await cdp(tabId, 'Network.getResponseBody', { requestId: e.requestId }).catch((err) => ({ error: String(err.message || err) }));
      if (r.error) out.responseBody = `(unavailable: ${r.error})`;
      else if (r.base64Encoded) out.responseBody = `(binary, ${Math.round(r.body.length * 0.75)} bytes)`;
      else out.responseBody = r.body.length > 20000 ? r.body.slice(0, 20000) + `\n…(${r.body.length} chars total)` : r.body;
    }
    return out;
  },

  async resize(s, { width, height, reset }) {
    const tabId = await currentTab(s);
    if (reset) {
      await cdp(tabId, 'Emulation.clearDeviceMetricsOverride');
      return pageInfo(tabId, 'Viewport reset to the window size');
    }
    await cdp(tabId, 'Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
    return pageInfo(tabId, `Viewport of this agent tab set to ${width}x${height} (your window is not resized)`);
  },

  async wait_for(s, { text, textGone, seconds, timeout = 15, networkIdle }) {
    const tabId = await currentTab(s);
    if (seconds) await sleep(seconds * 1000);
    if (networkIdle) {
      const ok = await waitNetworkIdle(tabId, { timeout: timeout * 1000, idleMs: 500 });
      if (!ok && !text && !textGone) return pageInfo(tabId, `Network still busy after ${timeout}s`);
    }
    const deadline = Date.now() + timeout * 1000;
    if (text) {
      while (!(await evalFn(tabId, pageHasText, { text }).catch(() => false))) {
        if (st(tabId).dialog) return pageInfo(tabId, 'Stopped waiting.');
        if (Date.now() > deadline) throw new Error(`Text "${text}" did not appear within ${timeout}s`);
        await sleep(300);
      }
    }
    if (textGone) {
      while (await evalFn(tabId, pageHasText, { text: textGone }).catch(() => true)) {
        if (st(tabId).dialog) return pageInfo(tabId, 'Stopped waiting.');
        if (Date.now() > deadline) throw new Error(`Text "${textGone}" still present after ${timeout}s`);
        await sleep(300);
      }
    }
    return pageInfo(tabId, 'Wait finished');
  },

  async screenshot(s, { fullPage, ref, format = 'png' }) {
    const tabId = await currentTab(s);
    assertNoDialog(tabId);
    await focusTab(tabId);
    await ensureCursor(s, tabId).catch(() => {});
    const params = { format };
    if (format === 'jpeg') params.quality = 70;
    if (ref) {
      await locate(tabId, ref);
      const box = await evalFn(tabId, (a) => {
        const r = window.__agentLib.get(a.ref).getBoundingClientRect();
        return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height };
      }, { ref });
      params.clip = { ...box, scale: 1 };
      params.captureBeyondViewport = true;
    } else if (fullPage) {
      const m = await cdp(tabId, 'Page.getLayoutMetrics');
      const size = m.cssContentSize || m.contentSize;
      params.captureBeyondViewport = true;
      params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(Math.ceil(size.height), 16000), scale: 1 };
    }
    await evalFn(tabId, () => window.__agentCursor?.showControl(false)).catch(() => {});
    try {
      const r = await cdp(tabId, 'Page.captureScreenshot', params, 30000);
      return { data: r.data, mimeType: `image/${format}` };
    } finally {
      evalFn(tabId, () => window.__agentCursor?.showControl(true)).catch(() => {});
    }
  },

  async pdf(s, { landscape = false, printBackground = true, scale = 1, paper = 'A4', method = 'auto' }) {
    const tabId = await currentTab(s);
    assertNoDialog(tabId);
    const PAPER = { A4: [8.27, 11.69], A3: [11.69, 16.54], Letter: [8.5, 11], Legal: [8.5, 14] };
    const [pw, ph] = PAPER[paper] || PAPER.A4;
    const hide = (on) => evalFn(tabId, (a) => {
      const c = window.__agentCursor;
      if (c) { c.host.style.display = a.on ? 'none' : ''; c.showControl(!a.on); }
    }, { on }).catch(() => {});
    await hide(true);
    let reason = '';
    try {
      if (method !== 'image') {
        try {
          const r = await cdp(tabId, 'Page.printToPDF', {
            landscape, printBackground, scale, paperWidth: pw, paperHeight: ph, transferMode: 'ReturnAsBase64',
          }, 60000);
          return { kind: 'pdf', data: r.data };
        } catch (e) {
          reason = String(e?.message || e);
          if (method === 'print') throw new Error(`Page.printToPDF failed: ${reason}`);
        }
      }
      // Fallback for regular (headed) Chrome, where printToPDF may be unavailable:
      // full-page screenshots sliced to the paper ratio, assembled into a PDF by the MCP server.
      await focusTab(tabId);
      const m = await cdp(tabId, 'Page.getLayoutMetrics');
      const size = m.cssContentSize || m.contentSize;
      const W = Math.ceil(size.width), H = Math.ceil(size.height);
      const [pageWIn, pageHIn] = landscape ? [ph, pw] : [pw, ph];
      const sliceH = Math.max(200, Math.round((W * pageHIn) / pageWIn));
      const tiles = [];
      for (let y = 0; y < H && tiles.length < 60; y += sliceH) {
        const h = Math.min(sliceH, H - y);
        const r = await cdp(tabId, 'Page.captureScreenshot', {
          format: 'jpeg', quality: 85, captureBeyondViewport: true, clip: { x: 0, y, width: W, height: h, scale: 1 },
        }, 30000);
        tiles.push({ data: r.data, cssW: W, cssH: h });
      }
      return { kind: 'images', tiles, pageWIn, pageHIn, truncated: H > sliceH * 60, reason };
    } finally {
      await hide(false);
    }
  },

  async ask_user(s, { message, reply, timeout = 300, okLabel, noLabel }) {
    if (s.ask) throw new Error('Already waiting for the user to answer.');
    const tabId = await currentTab(s);
    await attach(tabId);
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const opts = { id, agent: s.agent, color: COLOR_HEX[s.color], message, reply: !!reply, okLabel, noLabel };
    const src = `(${installAsk.toString()})(${JSON.stringify(opts)});`;
    // Re-inject on every new document while open (login redirects, SSO hops).
    const { identifier } = await cdp(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: src });
    await cdp(tabId, 'Runtime.evaluate', { expression: src }).catch(() => {});
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    let resolveFn;
    const answered = new Promise((r) => { resolveFn = r; });
    s.ask = { id, tabId, resolve: (v) => resolveFn(v) };
    updateGroup(s);
    chrome.notifications.create(`ask-${s.id}`, {
      type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: `${s.agent} needs you`, message: String(message).slice(0, 200), priority: 2, requireInteraction: true,
    }).catch?.(() => {});
    const timer = setTimeout(() => resolveFn({ answered: false, timedOut: true }), timeout * 1000);
    try {
      const a = await answered;
      const info = await pageInfo(tabId, '');
      return { ...a, url: info.url, title: info.title };
    } finally {
      clearTimeout(timer);
      s.ask = null;
      updateGroup(s);
      chrome.notifications.clear(`ask-${s.id}`);
      if (attached.has(tabId)) {
        await cdp(tabId, 'Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
        await evalFn(tabId, removeAsk).catch(() => {});
      }
    }
  },

  async evaluate(s, { expression, ref }) {
    const tabId = await currentTab(s);
    assertNoDialog(tabId);
    if (ref) {
      // expression is a function source called with the element: (el) => el.textContent
      const objectId = await objectIdForRef(tabId, ref);
      const r = await cdp(tabId, 'Runtime.callFunctionOn', {
        objectId, functionDeclaration: expression, arguments: [{ objectId }], returnByValue: true, awaitPromise: true, userGesture: true,
      });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    }
    return evalExpression(tabId, expression);
  },

  async tabs(s, { action, index, url }) {
    if (action === 'new') {
      const href = url ? checkUrl(url) : 'about:blank';
      const tabId = await newAgentTab(s, href);
      if (url) await waitForLoad(tabId, { url: href });
    }
    const list = [];
    for (const id of s.tabs) {
      const t = await chrome.tabs.get(id).catch(() => null);
      if (t) list.push(t);
    }
    list.sort((a, b) => a.index - b.index);
    if (action === 'select' || action === 'close') {
      const t = list[index];
      if (!t) throw new Error(`No agent tab at index ${index}`);
      if (action === 'select') {
        s.current = t.id;
        await chrome.tabs.update(t.id, { active: true });
      } else {
        await chrome.tabs.remove(t.id);
        list.splice(index, 1);
      }
    }
    return {
      tabs: list.map((t, i) => ({ index: i, title: t.title, url: t.url, current: t.id === s.current })),
    };
  },

  async release(s) {
    if (s.teach?.recording) await finishTeach(s, 'released');
    s.ask?.resolve({ answered: false, released: true });
    s.paused = false;
    await releaseSession(s);
    return { message: 'Released agent tabs (left open for you).' };
  },

  async teach(s, params) {
    return TEACH[params.action](s, params);
  },
};

// ---------------- teach mode ----------------

const RECORDER_SRC = (name) => `${LIB_SRC}(${installRecorder.toString()})(${JSON.stringify({ name })});`;

function teachFor(tabId) {
  for (const s of sessions.values()) if (s.teach?.recording && s.teach.tabId === tabId) return s;
  return null;
}

function onRecorderEvent(tabId, payload) {
  const s = teachFor(tabId);
  if (!s) return;
  let evt;
  try { evt = JSON.parse(payload); } catch { return; }
  const T = s.teach;
  if (evt.type === 'stop') { finishTeach(s, 'stopped by user'); return; }
  const last = T.steps[T.steps.length - 1];
  if (evt.type === 'page' && last?.type === 'page' && last.url === evt.url) return;
  // Collapse repeated fills of the same field.
  if (evt.type === 'fill' && last?.type === 'fill' && last.target?.css === evt.target?.css) T.steps.pop();
  evt.t = Date.now() - T.startedAt;
  T.steps.push(evt);
  const idx = T.steps.length - 1;
  evalFn(tabId, (a) => window.__agentRecorder?.setCount(a.n), { n: T.steps.length }).catch(() => {});
  if (['page', 'click', 'check', 'select', 'press'].includes(evt.type)) scheduleShot(s, idx);
}

function scheduleShot(s, idx) {
  const T = s.teach;
  if (T.shots.size >= MAX_TEACH_SHOTS) return;
  setTimeout(async () => {
    if (!T.recording || st(T.tabId).dialog) return;
    try {
      const r = await cdp(T.tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 55 }, 8000);
      T.shots.set(idx, r.data);
    } catch {}
  }, 700);
}

async function finishTeach(s, reason) {
  const T = s.teach;
  if (!T || !T.recording) return;
  T.recording = false;
  T.reason = reason;
  T.endedAt = Date.now();
  if (attached.has(T.tabId)) {
    if (T.scriptId) await cdp(T.tabId, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: T.scriptId }).catch(() => {});
    await evalFn(T.tabId, () => window.__agentRecorder?.remove()).catch(() => {});
  }
}

const TEACH = {
  async start(s, { name, url }) {
    if (!name) throw new Error('name is required');
    if (s.teach?.recording) throw new Error(`Already recording "${s.teach.name}".`);
    let tabId;
    if (url) {
      const href = checkUrl(url);
      tabId = s.current == null ? await newAgentTab(s, href) : await currentTab(s);
      const loaded = waitForLoad(tabId, { url: href });
      if ((await chrome.tabs.get(tabId)).url !== href) await chrome.tabs.update(tabId, { url: href });
      await loaded;
    } else {
      tabId = await currentTab(s);
    }
    await focusTab(tabId);
    await attach(tabId);
    await evalFn(tabId, removeCursor).catch(() => {});
    s.teach = { name, tabId, recording: true, startedAt: Date.now(), steps: [], shots: new Map(), scriptId: null };
    await cdp(tabId, 'Runtime.addBinding', { name: '__agentCursorRecord' });
    const r = await cdp(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: RECORDER_SRC(name) });
    s.teach.scriptId = r.identifier;
    await cdp(tabId, 'Runtime.evaluate', { expression: RECORDER_SRC(name) });
    const tab = await chrome.tabs.get(tabId);
    return { message: `Recording "${name}" in tab "${tab.title}"`, url: tab.url, title: tab.title };
  },

  async stop(s) {
    if (!s.teach) throw new Error('No teach session.');
    await finishTeach(s, 'stopped by agent');
    return TEACH.status(s);
  },

  async status(s) {
    const T = s.teach;
    if (!T) return { recording: false, steps: 0 };
    return { name: T.name, recording: T.recording, steps: T.steps.length, reason: T.reason, shots: T.shots.size };
  },

  // Hands the recording to the MCP server, which writes playbook.md / replay.js / SITE.md.
  async export(s) {
    const T = s.teach;
    if (!T) throw new Error('Nothing recorded. Start with action=start.');
    if (T.recording) await finishTeach(s, 'stopped for build');
    return {
      name: T.name, startedAt: T.startedAt, endedAt: T.endedAt, reason: T.reason,
      steps: T.steps, shots: Object.fromEntries(T.shots),
    };
  },
};

async function releaseSession(s) {
  s.ask?.resolve({ answered: false, released: true });
  for (const tabId of s.tabs) {
    if (attached.has(tabId)) {
      await evalFn(tabId, removeCursor).catch(() => {});
      await chrome.debugger.detach({ tabId }).catch(() => {});
      attached.delete(tabId);
    }
  }
  if (await groupAlive(s.groupId)) {
    await chrome.tabGroups.update(s.groupId, { title: `${groupTitle(s)} ✓`, color: 'grey' }).catch(() => {});
  }
  s.tabs.clear();
  s.current = null;
  s.groupId = null;
}
