// Functions injected into pages via CDP Runtime.evaluate as `(${fn})(args)`.
// Every function must be self-contained (no closures over module scope).
// DOM is built with createElement (no innerHTML) so Trusted-Types pages don't block it.
//
// installLib() is prepended to every evaluation and defines window.__agentLib once per document:
// role/name computation, stable element refs, locator resolution. Other functions use it.

export function installLib() {
  const VERSION = 3;
  if (window.__agentLib && window.__agentLib.version === VERSION) return;

  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[contenteditable=""],[contenteditable="true"],' +
    '[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],' +
    '[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=combobox],[role=textbox],' +
    '[role=searchbox],[role=slider],[role=spinbutton],[role=treeitem],[onclick],[tabindex]:not([tabindex="-1"])';

  const clean = (s, n = 80) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);

  function visible(el) {
    if (!el || !el.isConnected) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function labelText(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria;
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent).join(' ');
      if (t.trim()) return t;
    }
    if (el.labels && el.labels.length) return el.labels[0].textContent;
    return '';
  }
  function nameOf(el) {
    return clean(labelText(el) || el.innerText || el.placeholder || el.title || el.alt ||
      el.querySelector?.('img[alt]')?.alt || el.getAttribute('name') || '');
  }
  function roleOf(el) {
    const r = el.getAttribute('role');
    if (r) return r.split(/\s+/)[0];
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'generic';
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox' || t === 'radio') return t;
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img') return 'img';
    if (el.isContentEditable) return 'textbox';
    return tag;
  }

  // Stable refs: the same element keeps the same ref across snapshots on this document.
  let counter = 0;
  const idOf = new WeakMap();
  const byRef = new Map();
  function refFor(el) {
    let ref = idOf.get(el);
    if (!ref) {
      ref = 'e' + (++counter);
      idOf.set(el, ref);
      byRef.set(ref, new WeakRef(el));
    }
    return ref;
  }
  function get(ref) {
    const el = byRef.get(ref)?.deref();
    return el && el.isConnected ? el : null;
  }

  function allDeep(root, selector, out = []) {
    for (const el of root.querySelectorAll(selector)) out.push(el);
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) allDeep(el.shadowRoot, selector, out);
    return out;
  }
  const isOurs = (el) => !!el.closest?.('agent-cursor,agent-cursor-recorder,agent-cursor-control,agent-cursor-ask');

  function interactive(root = document) {
    return [...new Set(allDeep(root, INTERACTIVE))].filter((el) => !isOurs(el) && visible(el));
  }

  function describe(el) {
    const tag = el.tagName.toLowerCase();
    const d = { tag, role: roleOf(el), name: nameOf(el) };
    const testid = el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-test');
    if (testid) d.testid = testid;
    if (el.id && el.id.length < 40 && !/\d{3,}|[:]|^[a-f0-9-]{16,}$/i.test(el.id)) d.id = el.id;
    if (el.getAttribute('name')) d.nameAttr = el.getAttribute('name');
    if (el.placeholder) d.placeholder = el.placeholder;
    const lab = clean(labelText(el));
    if (lab) d.label = lab;
    if (tag === 'input') d.type = (el.type || 'text').toLowerCase();
    d.text = clean(el.innerText || el.value || '', 200);
    // short CSS path
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 5) {
      let p = cur.tagName.toLowerCase();
      if (cur.id && !/\d{3,}/.test(cur.id)) { parts.unshift(`${p}#${CSS.escape(cur.id)}`); break; }
      const sib = cur.parentElement ? [...cur.parentElement.children].filter((c) => c.tagName === cur.tagName) : [];
      if (sib.length > 1) p += `:nth-of-type(${sib.indexOf(cur) + 1})`;
      parts.unshift(p);
      cur = cur.parentElement;
    }
    d.css = parts.join(' > ');
    return d;
  }

  const norm = (s) => clean(s, 10000).toLowerCase();
  const matches = (hay, needle, exact) => exact ? clean(hay, 10000) === clean(needle, 10000) : norm(hay).includes(norm(needle));

  // Locator step: { kind: 'css'|'text'|'role'|'label'|'placeholder'|'testid'|'ref', value, name?, exact?, hasText? }
  function findStep(scopes, step) {
    const out = [];
    for (const scope of scopes) {
      let cands;
      switch (step.kind) {
        case 'ref': { const el = get(step.value); cands = el ? [el] : []; break; }
        case 'css': cands = allDeep(scope, step.value); break;
        case 'testid':
          cands = allDeep(scope, `[data-testid="${CSS.escape(step.value)}"],[data-test-id="${CSS.escape(step.value)}"],[data-test="${CSS.escape(step.value)}"]`);
          break;
        case 'placeholder':
          cands = allDeep(scope, '[placeholder]').filter((e) => matches(e.placeholder, step.value, step.exact));
          break;
        case 'label':
          cands = allDeep(scope, 'input,textarea,select,[contenteditable],[role=textbox],[role=combobox],[role=checkbox],[role=radio],[aria-label]')
            .filter((e) => matches(labelText(e), step.value, step.exact));
          break;
        case 'role':
          cands = allDeep(scope, '*').filter((e) => roleOf(e) === step.value &&
            (step.name == null || matches(nameOf(e), step.name, step.exact)));
          break;
        case 'text': {
          // Smallest elements whose text contains the value.
          const all = allDeep(scope, 'body *').filter((e) => !isOurs(e) && !['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(e.tagName) &&
            matches(e.innerText || e.value || '', step.value, step.exact));
          cands = all.filter((e) => !all.some((o) => o !== e && e.contains(o)));
          break;
        }
        default: throw new Error('bad locator kind ' + step.kind);
      }
      if (step.hasText != null) cands = cands.filter((e) => matches(e.innerText || '', step.hasText, false));
      out.push(...cands);
    }
    return [...new Set(out)].filter((e) => !isOurs(e));
  }

  function resolve(chain, nth) {
    let scopes = [document];
    for (const step of chain) scopes = findStep(scopes, step);
    const vis = scopes.filter(visible);
    const pool = vis.length ? vis : scopes;
    let el = null;
    if (nth === -1) el = pool[pool.length - 1] || null;
    else el = pool[nth || 0] || null;
    return { count: scopes.length, visibleCount: vis.length, el };
  }

  window.__agentLib = { version: VERSION, clean, visible, nameOf, roleOf, labelText, refFor, get, interactive, describe, resolve, allDeep, isOurs };
}

export function installCursor(opts) {
  const { label, color, x, y, paused } = opts;
  const existing = window.__agentCursor;
  if (existing && existing.host.isConnected) {
    existing.setLabel(label, color);
    existing.setPaused(!!paused);
    return existing.pos();
  }
  const font = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  // aria-hidden keeps our overlay out of the accessibility-tree snapshot.
  const host = document.createElement('agent-cursor');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = [
    'all: initial', 'position: fixed', 'left: 0', 'top: 0', 'z-index: 2147483647',
    'pointer-events: none', 'display: block', 'width: 0', 'height: 0',
    `transform: translate(${x}px, ${y}px)`,
    'transition: transform 420ms cubic-bezier(.22,.8,.3,1)', 'will-change: transform',
  ].join(';');
  const root = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = `
    .wrap { position: absolute; left: 0; top: 0; }
    svg { position: absolute; left: -2px; top: -2px; width: 26px; height: 26px;
          filter: drop-shadow(0 1px 2px rgba(0,0,0,.45)); }
    .label { position: absolute; left: 16px; top: 19px; white-space: nowrap;
             font: 600 11px/1 ${font};
             color: #fff; padding: 4px 7px; border-radius: 10px;
             box-shadow: 0 1px 3px rgba(0,0,0,.35); animation: pulse 1.6s ease-in-out infinite; }
    .paused .label { animation: none; }
    @keyframes pulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: .72; transform: scale(.94); } }
    .ripple { position: absolute; left: -14px; top: -14px; width: 28px; height: 28px; border-radius: 50%;
              border: 2px solid var(--c); opacity: 0; }
    .ripple.go { animation: ripple 450ms ease-out; }
    @keyframes ripple { from { opacity: .9; transform: scale(.3); } to { opacity: 0; transform: scale(1.6); } }
  `;
  const wrap = document.createElement('div');
  wrap.className = 'wrap';

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M3 2 L3 19 L7.5 14.8 L10.6 21.5 L13.4 20.3 L10.4 13.7 L16.5 13.7 Z');
  path.setAttribute('fill', '#fff');
  path.setAttribute('stroke', '#111');
  path.setAttribute('stroke-width', '1.4');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);

  const ripple = document.createElement('div');
  ripple.className = 'ripple';
  const lab = document.createElement('div');
  lab.className = 'label';

  wrap.append(ripple, svg, lab);
  root.append(style, wrap);
  document.documentElement.appendChild(host);

  // Pause / take-over control (bottom-left). The only clickable part of the overlay.
  const ctl = document.createElement('agent-cursor-control');
  ctl.setAttribute('aria-hidden', 'true');
  ctl.style.cssText = 'all: initial; position: fixed; left: 12px; bottom: 12px; z-index: 2147483647; display: block;';
  const croot = ctl.attachShadow({ mode: 'closed' });
  const cstyle = document.createElement('style');
  cstyle.textContent = `
    .pill { display: flex; align-items: center; gap: 6px; font: 600 11px/1 ${font}; color: #fff;
            background: rgba(32,33,36,.92); padding: 5px 5px 5px 9px; border-radius: 14px;
            box-shadow: 0 2px 8px rgba(0,0,0,.35); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--c); }
    .name { max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    button { all: unset; cursor: pointer; font: 600 11px/1 ${font}; color: #fff; background: #3c4043;
             padding: 5px 8px; border-radius: 10px; }
    button:hover { background: #5f6368; }
    .paused button { background: #188038; }
  `;
  const pill = document.createElement('div');
  pill.className = 'pill';
  const dot = document.createElement('span'); dot.className = 'dot';
  const nm = document.createElement('span'); nm.className = 'name';
  const btn = document.createElement('button');
  pill.append(dot, nm, btn);
  croot.append(cstyle, pill);
  document.documentElement.appendChild(ctl);

  let cx = x, cy = y, isPaused = false, curLabel = label, curColor = color;
  const render = () => {
    lab.textContent = isPaused ? `⏸ ${curLabel}` : curLabel;
    lab.style.background = isPaused ? '#5f6368' : curColor;
    wrap.style.setProperty('--c', curColor);
    wrap.classList.toggle('paused', isPaused);
    pill.style.setProperty('--c', isPaused ? '#9aa0a6' : curColor);
    pill.classList.toggle('paused', isPaused);
    nm.textContent = isPaused ? `${curLabel} paused — your turn` : `${curLabel} is working`;
    btn.textContent = isPaused ? '▶ Resume' : '⏸ Pause';
  };
  btn.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    try { window.__agentCursorUser(JSON.stringify({ type: isPaused ? 'resume' : 'pause' })); } catch {}
  }, true);

  const api = {
    host,
    setLabel(text, c) { curLabel = text; curColor = c; render(); },
    setPaused(p) { isPaused = p; render(); },
    showControl(show) { ctl.style.display = show ? 'block' : 'none'; },
    moveTo(nx, ny, ms) {
      const d = Math.hypot(nx - cx, ny - cy);
      const dur = ms ?? Math.round(Math.min(700, Math.max(180, d * 0.9)));
      host.style.transitionDuration = dur + 'ms';
      host.style.transform = `translate(${nx}px, ${ny}px)`;
      cx = nx; cy = ny;
      return dur;
    },
    click() {
      ripple.classList.remove('go');
      void ripple.offsetWidth;
      ripple.classList.add('go');
    },
    pos() { return { x: cx, y: cy }; },
    remove() { host.remove(); ctl.remove(); delete window.__agentCursor; },
  };
  isPaused = !!paused;
  render();
  window.__agentCursor = api;
  new MutationObserver(() => {
    if (window.__agentCursor !== api) return;
    if (!host.isConnected) document.documentElement.appendChild(host);
    if (!ctl.isConnected) document.documentElement.appendChild(ctl);
  }).observe(document.documentElement, { childList: true });
  return api.pos();
}

export function removeCursor() {
  window.__agentCursor?.remove();
}

// Question banner for browser_ask_user. Self-contained: it is also re-injected on every new
// document while the question is open (e.g. the user goes through a login redirect).
export function installAsk(opts) {
  if (window.top !== window) return;
  const show = () => {
    if (window.__agentAsk?.id === opts.id && window.__agentAsk.host.isConnected) return;
    window.__agentAsk?.host.remove();
    const font = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const host = document.createElement('agent-cursor-ask');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all: initial; position: fixed; top: 14px; left: 50%; transform: translateX(-50%); z-index: 2147483647; display: block;';
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .card { font: 13px/1.45 ${font}; color: #202124; background: #fff; border-radius: 14px; padding: 14px 16px;
              width: min(440px, calc(100vw - 40px)); box-sizing: border-box;
              box-shadow: 0 8px 28px rgba(0,0,0,.28); border-top: 4px solid ${opts.color}; }
      .who { font-weight: 700; font-size: 12px; color: ${opts.color}; margin-bottom: 4px; }
      .msg { white-space: pre-wrap; margin-bottom: 10px; }
      textarea { font: inherit; width: 100%; box-sizing: border-box; border: 1px solid #dadce0; border-radius: 8px;
                 padding: 6px 8px; min-height: 44px; margin-bottom: 10px; }
      .row { display: flex; gap: 8px; justify-content: flex-end; }
      button { all: unset; cursor: pointer; font: 600 12px/1 ${font}; padding: 8px 12px; border-radius: 9px; }
      .ok { background: #188038; color: #fff; }
      .no { background: #f1f3f4; color: #3c4043; }
    `;
    const card = document.createElement('div'); card.className = 'card';
    const who = document.createElement('div'); who.className = 'who'; who.textContent = `${opts.agent} needs you`;
    const msg = document.createElement('div'); msg.className = 'msg'; msg.textContent = opts.message;
    card.append(who, msg);
    let ta = null;
    if (opts.reply) {
      ta = document.createElement('textarea');
      ta.placeholder = 'Reply (optional)';
      card.append(ta);
    }
    const row = document.createElement('div'); row.className = 'row';
    const no = document.createElement('button'); no.className = 'no'; no.textContent = opts.noLabel || "Can't do it";
    const ok = document.createElement('button'); ok.className = 'ok'; ok.textContent = opts.okLabel || 'Done ✓';
    row.append(no, ok);
    card.append(row);
    root.append(style, card);
    document.documentElement.appendChild(host);
    const answer = (yes) => (e) => {
      e.preventDefault(); e.stopPropagation();
      try { window.__agentCursorUser(JSON.stringify({ type: 'answer', id: opts.id, ok: yes, text: ta ? ta.value : '' })); } catch {}
      host.remove();
    };
    ok.addEventListener('click', answer(true), true);
    no.addEventListener('click', answer(false), true);
    window.__agentAsk = { id: opts.id, host };
  };
  if (document.documentElement) show();
  else document.addEventListener('DOMContentLoaded', show, { once: true });
}

export function removeAsk() {
  window.__agentAsk?.host.remove();
  delete window.__agentAsk;
}

export function snapshotPage(opts) {
  const L = window.__agentLib;
  const maxElements = opts.maxElements ?? 250;
  const maxText = opts.maxText ?? 4000;
  const vw = innerWidth, vh = innerHeight;
  const elements = [];
  let truncated = false;
  for (const el of L.interactive()) {
    if (elements.length >= maxElements) { truncated = true; break; }
    elements.push(itemFor(el));
  }
  function itemFor(el) {
    const r = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const item = { ref: L.refFor(el), role: L.roleOf(el), name: L.nameOf(el) };
    if (tag === 'input' && el.type && !['text', 'checkbox', 'radio'].includes(el.type)) item.type = el.type;
    if ((tag === 'input' || tag === 'textarea') && el.type !== 'password' && !['checkbox', 'radio'].includes(el.type) && el.value) {
      item.value = L.clean(el.value, 60);
    }
    if (tag === 'select') item.value = L.clean(el.selectedOptions?.[0]?.textContent, 60);
    if (el.type === 'checkbox' || el.type === 'radio') item.checked = el.checked;
    else if (el.getAttribute('aria-checked')) item.checked = el.getAttribute('aria-checked') === 'true';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
    if (tag === 'a' && el.href && !el.href.startsWith('javascript:')) item.href = el.href.slice(0, 120);
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) item.offscreen = true;
    return item;
  }
  const dialog = document.querySelector('dialog[open],[role=dialog][aria-modal=true],[role=alertdialog]');
  return {
    url: location.href,
    title: document.title,
    elements,
    truncated,
    dialog: dialog ? L.clean(dialog.innerText, 120) : undefined,
    text: maxText ? (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, maxText) : '',
  };
}

// Search interactive elements and visible text; every hit gets a ref the agent can act on.
export function findInPage(opts) {
  const L = window.__agentLib;
  let test;
  if (opts.regex) {
    const re = new RegExp(opts.query, 'i');
    test = (s) => re.test(s || '');
  } else {
    const q = opts.query.toLowerCase();
    test = (s) => (s || '').toLowerCase().includes(q);
  }
  const limit = opts.limit ?? 30;
  const hits = [];
  const seen = new Set();
  for (const el of L.interactive()) {
    if (hits.length >= limit) break;
    const name = L.nameOf(el);
    if (test(name) || test(el.value) || test(el.getAttribute('href'))) {
      seen.add(el);
      hits.push({ ref: L.refFor(el), role: L.roleOf(el), name, kind: 'element' });
    }
  }
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode()) && hits.length < limit) {
    const t = node.nodeValue;
    if (!t || !t.trim() || !test(t)) continue;
    const el = node.parentElement;
    if (!el || seen.has(el) || L.isOurs(el) || ['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(el.tagName) || !L.visible(el)) continue;
    seen.add(el);
    hits.push({ ref: L.refFor(el), role: L.roleOf(el), name: L.clean(t, 160), kind: 'text' });
  }
  return { url: location.href, title: document.title, hits };
}

// Scrolls the element into view and returns its center in viewport CSS pixels.
export function locateRef(opts) {
  const L = window.__agentLib;
  const el = L.get(opts.ref);
  if (!el) return { error: `Ref ${opts.ref} not found or stale. Take a new browser_snapshot.` };
  if (opts.scroll !== false) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return { error: `Ref ${opts.ref} is not visible.` };
  const x = Math.round(r.left + r.width / 2);
  const y = Math.round(r.top + r.height / 2);
  const inView = x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight;
  return {
    x: Math.min(Math.max(x, 1), innerWidth - 1), y: Math.min(Math.max(y, 1), innerHeight - 1), inView,
    tag: el.tagName.toLowerCase(), type: (el.type || '').toLowerCase(), editable: el.isContentEditable,
  };
}

// Resolve a locator chain to a ref, for the Playwright-like facade used by run_code / replay.js.
export function resolveLocator(opts) {
  const L = window.__agentLib;
  const { count, visibleCount, el } = L.resolve(opts.chain, opts.nth);
  return { count, visibleCount, ref: el ? L.refFor(el) : null, visible: el ? L.visible(el) : false };
}

export function readElement(opts) {
  const L = window.__agentLib;
  const el = L.get(opts.ref);
  if (!el) return { error: 'stale ref' };
  switch (opts.prop) {
    case 'textContent': return { value: el.textContent };
    case 'innerText': return { value: el.innerText };
    case 'inputValue': return { value: el.value };
    case 'visible': return { value: L.visible(el) };
    case 'checked': return { value: el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.getAttribute('aria-checked') === 'true' };
    case 'attribute': return { value: el.getAttribute(opts.name) };
    case 'describe': return { value: L.describe(el) };
    default: return { error: 'unknown prop ' + opts.prop };
  }
}

export function prepareTyping(opts) {
  const el = window.__agentLib.get(opts.ref);
  if (!el) return { error: 'stale ref' };
  el.focus();
  if (opts.clear) {
    if (typeof el.select === 'function' && 'value' in el) el.select();
    else if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
  return { ok: true };
}

export function selectOptions(opts) {
  const el = window.__agentLib.get(opts.ref);
  if (!el || el.tagName.toLowerCase() !== 'select') return { error: `Ref ${opts.ref} is not a <select>.` };
  const wanted = opts.values.map((v) => v.trim().toLowerCase());
  const picked = [];
  for (const o of el.options) {
    const hit = wanted.includes(o.value.toLowerCase()) || wanted.includes(o.textContent.trim().toLowerCase());
    if (el.multiple) o.selected = hit;
    else if (hit && !picked.length) el.value = o.value;
    if (hit) picked.push(o.textContent.trim());
  }
  if (!picked.length) return { error: `No option matched ${JSON.stringify(opts.values)}.` };
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { picked };
}

export function checkedState(opts) {
  const el = window.__agentLib.get(opts.ref);
  if (!el) return { error: 'stale ref' };
  return { checked: el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.getAttribute('aria-checked') === 'true' };
}

// Resolves once the DOM has not changed for quietMs (or after timeout). Used after actions.
export function waitDomQuiet(opts) {
  const quietMs = opts.quietMs ?? 200, timeout = opts.timeout ?? 1500;
  return new Promise((resolve) => {
    let timer = null;
    const done = (v) => { obs.disconnect(); clearTimeout(timer); clearTimeout(hard); resolve(v); };
    const obs = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(() => done(true), quietMs); });
    obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    timer = setTimeout(() => done(true), quietMs);
    const hard = setTimeout(() => done(false), timeout);
  });
}

export function pageHasText(opts) {
  return (document.body?.innerText || '').includes(opts.text);
}

// ---------------------------------------------------------------------------------------------
// Teach-mode recorder. Injected on every document of the teach tab (addScriptToEvaluateOnNewDocument)
// and reports through the CDP binding window.__agentCursorRecord.

export function installRecorder(cfg) {
  if (window.top !== window) return; // main frame only
  if (window.__agentRecorder) return;
  const send = (evt) => { try { window.__agentCursorRecord(JSON.stringify(evt)); } catch {} };
  const L = () => window.__agentLib;

  let checkMode = false;
  let host, ui = {};
  const lastValues = new WeakMap();

  function buildToolbar() {
    host = document.createElement('agent-cursor-recorder');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; display: block;';
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .bar { font: 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #fff; background: #202124;
             border-radius: 12px; padding: 8px 10px; box-shadow: 0 4px 16px rgba(0,0,0,.35); display: flex;
             flex-direction: column; gap: 6px; min-width: 230px; }
      .row { display: flex; align-items: center; gap: 6px; }
      .dot { width: 9px; height: 9px; border-radius: 50%; background: #ea4335; animation: blink 1s infinite; }
      @keyframes blink { 50% { opacity: .3; } }
      .title { flex: 1; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      button { font: inherit; color: #fff; background: #3c4043; border: 0; border-radius: 8px; padding: 5px 9px; cursor: pointer; }
      button:hover { background: #5f6368; }
      button.on { background: #188038; }
      button.stop { background: #b3261e; }
      textarea { font: inherit; width: 100%; box-sizing: border-box; border-radius: 6px; border: 0; padding: 6px; min-height: 48px; }
      .hint { color: #bdc1c6; font-size: 11px; }
      .hidden { display: none; }
    `;
    const bar = document.createElement('div'); bar.className = 'bar';
    const row = document.createElement('div'); row.className = 'row';
    const dot = document.createElement('div'); dot.className = 'dot';
    const title = document.createElement('div'); title.className = 'title';
    title.textContent = `Recording: ${cfg.name}`;
    ui.count = document.createElement('span'); ui.count.className = 'hint';
    row.append(dot, title, ui.count);

    const btns = document.createElement('div'); btns.className = 'row';
    const note = document.createElement('button'); note.textContent = '✎ Note';
    ui.check = document.createElement('button'); ui.check.textContent = '✓ Check';
    const stop = document.createElement('button'); stop.textContent = '■ Stop'; stop.className = 'stop';
    btns.append(note, ui.check, stop);

    const noteBox = document.createElement('div'); noteBox.className = 'hidden';
    const ta = document.createElement('textarea'); ta.placeholder = 'Explain this step (what / why)…';
    const save = document.createElement('button'); save.textContent = 'Save note';
    noteBox.append(ta, save);

    ui.hint = document.createElement('div'); ui.hint.className = 'hint';
    ui.hint.textContent = 'Do the task in this tab. ✎ explain, ✓ then click the expected result, ■ when done.';

    bar.append(row, btns, noteBox, ui.hint);
    root.append(style, bar);
    document.documentElement.appendChild(host);

    note.onclick = () => { noteBox.className = noteBox.className ? '' : 'hidden'; ta.focus(); };
    save.onclick = () => {
      const text = ta.value.trim();
      if (text) send({ type: 'note', text, url: location.href });
      ta.value = ''; noteBox.className = 'hidden';
    };
    ui.check.onclick = () => setCheck(!checkMode);
    stop.onclick = () => send({ type: 'stop', url: location.href });
    new MutationObserver(() => { if (!host.isConnected) document.documentElement.appendChild(host); })
      .observe(document.documentElement, { childList: true });
  }

  function setCheck(on) {
    checkMode = on;
    if (!ui.check) return;
    ui.check.className = on ? 'on' : '';
    ui.hint.textContent = on ? 'Click the element that shows the expected result.' :
      'Do the task in this tab. ✎ explain, ✓ then click the expected result, ■ when done.';
    document.documentElement.style.cursor = on ? 'crosshair' : '';
  }

  const fromToolbar = (e) => host && e.composedPath().includes(host);
  const target = (e) => {
    const t = e.composedPath()[0];
    return t && t.nodeType === 1 ? t : e.target;
  };
  // Prefer the nearest interactive ancestor for clicks on icons/spans inside buttons.
  function actionable(el) {
    return el.closest('a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=checkbox],' +
      '[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=treeitem],[onclick],[contenteditable=true]') || el;
  }
  const isTextField = (el) => (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color'].includes((el.type || 'text').toLowerCase())) ||
    el.tagName === 'TEXTAREA' || el.isContentEditable;

  const block = (e) => {
    if (!checkMode || fromToolbar(e)) return;
    e.preventDefault(); e.stopImmediatePropagation();
  };
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) window.addEventListener(t, block, true);

  window.addEventListener('click', (e) => {
    if (fromToolbar(e) || !e.isTrusted) return;
    const el = target(e);
    if (checkMode) {
      e.preventDefault(); e.stopImmediatePropagation();
      const d = L().describe(el);
      send({ type: 'check', target: d, text: L().clean(el.innerText || el.value || '', 300), url: location.href });
      const prev = el.style.outline;
      el.style.outline = '3px solid #188038';
      setTimeout(() => { el.style.outline = prev; }, 1200);
      setCheck(false);
      return;
    }
    const a = actionable(el);
    if (a.tagName === 'SELECT' || isTextField(a)) return; // recorded as select/fill on change
    send({ type: 'click', target: L().describe(a), url: location.href });
  }, true);

  window.addEventListener('change', (e) => {
    if (fromToolbar(e) || !e.isTrusted) return;
    const el = target(e);
    if (el.tagName === 'SELECT') {
      send({ type: 'select', target: L().describe(el), values: [...el.selectedOptions].map((o) => o.textContent.trim()), url: location.href });
    } else if (isTextField(el)) {
      flushFill(el);
    }
  }, true);

  function flushFill(el) {
    const value = el.isContentEditable ? el.innerText : el.value;
    if (lastValues.get(el) === value) return;
    lastValues.set(el, value);
    const secret = el.type === 'password' || /pass|secret|token|otp|pin|cvv/i.test(el.name || el.id || el.autocomplete || '');
    send({ type: 'fill', target: L().describe(el), value: secret ? '' : value, secret, url: location.href });
  }
  window.addEventListener('blur', (e) => {
    const el = target(e);
    if (el && el.isContentEditable && !fromToolbar(e)) flushFill(el);
  }, true);

  window.addEventListener('keydown', (e) => {
    if (fromToolbar(e) || !e.isTrusted) return;
    if (!['Enter', 'Escape', 'Tab'].includes(e.key)) return;
    const el = target(e);
    if (isTextField(el)) flushFill(el);
    send({ type: 'press', key: e.key, target: el && el !== document.body ? L().describe(el) : null, url: location.href });
  }, true);

  let lastUrl = null;
  const reportPage = () => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    send({ type: 'page', url: location.href, title: document.title });
  };
  const start = () => { buildToolbar(); reportPage(); setInterval(reportPage, 500); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();

  window.__agentRecorder = {
    setCount(n) { if (ui.count) ui.count.textContent = `${n} steps`; },
    remove() { host?.remove(); setCheck(false); window.__agentRecorder = { removed: true, setCount() {}, remove() {} }; },
  };
}
