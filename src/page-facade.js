// A Playwright-like `page` object for browser_run_code_unsafe and generated replay.js files.
// Every action goes through the same extension calls as the individual tools, so the agent cursor
// is shown and the work stays inside the agent's tab group.
//
// Supported: page.goto/goBack/reload/url/title/waitForTimeout/waitForURL/waitForLoadState/evaluate/
// screenshot/snapshot/find/bringToFront/setViewportSize/handleDialog, page.keyboard.press/type,
// page.mouse.wheel, page.click/fill/type/press/hover/check/uncheck/selectOption/dblclick/textContent/
// innerText/inputValue/isVisible/waitForSelector(selector), and locators:
// page.locator(css | "text=..." | 'css:has-text("x")'), getByRole(role, {name, exact}), getByText,
// getByLabel, getByPlaceholder, getByTestId, getByRef("e12"), with .first/.last/.nth/.locator/.filter.

import fs from 'node:fs';
import path from 'node:path';

function parseSelector(sel) {
  if (sel.startsWith('text=')) {
    const v = sel.slice(5);
    const quoted = /^"(.*)"$/.exec(v);
    return { kind: 'text', value: quoted ? quoted[1] : v, exact: !!quoted };
  }
  if (sel.startsWith('ref=')) return { kind: 'ref', value: sel.slice(4) };
  if (/^e\d+$/.test(sel)) return { kind: 'ref', value: sel };
  const has = /:has-text\((["'])(.*?)\1\)/.exec(sel);
  if (has) return { kind: 'css', value: sel.replace(has[0], '') || '*', hasText: has[2] };
  return { kind: 'css', value: sel };
}

export function createPage(call) {
  const DEFAULT_TIMEOUT = 10;

  class Locator {
    constructor(chain, nth = 0) { this.chain = chain; this._nth = nth; }
    _with(step) { return new Locator([...this.chain, step], 0); }
    locator(sel) { return this._with(parseSelector(sel)); }
    getByRole(role, o = {}) { return this._with({ kind: 'role', value: role, name: o.name, exact: o.exact }); }
    getByText(text, o = {}) { return this._with({ kind: 'text', value: text, exact: o.exact }); }
    getByLabel(text, o = {}) { return this._with({ kind: 'label', value: text, exact: o.exact }); }
    getByPlaceholder(text, o = {}) { return this._with({ kind: 'placeholder', value: text, exact: o.exact }); }
    getByTestId(id) { return this._with({ kind: 'testid', value: id }); }
    filter({ hasText }) {
      const chain = [...this.chain];
      chain[chain.length - 1] = { ...chain[chain.length - 1], hasText };
      return new Locator(chain, this._nth);
    }
    first() { return new Locator(this.chain, 0); }
    last() { return new Locator(this.chain, -1); }
    nth(i) { return new Locator(this.chain, i); }
    toString() { return JSON.stringify(this.chain) + (this._nth ? `[${this._nth}]` : ''); }

    async _resolve(timeout = DEFAULT_TIMEOUT, state = 'visible') {
      const r = await call('resolve', { chain: this.chain, nth: this._nth, timeout, state });
      if (r.timedOut || (state !== 'detached' && state !== 'hidden' && !r.ref)) {
        throw new Error(`Locator ${this} not ${state} after ${timeout}s (matched ${r.count}, visible ${r.visibleCount ?? 0})`);
      }
      return r;
    }
    async _ref(o = {}) { return (await this._resolve(o.timeout ?? DEFAULT_TIMEOUT, o.state || 'visible')).ref; }

    async click(o = {}) { return call('click', { ref: await this._ref(o), button: o.button, doubleClick: o.clickCount === 2 }); }
    async dblclick(o = {}) { return call('click', { ref: await this._ref(o), doubleClick: true }); }
    async hover(o = {}) { return call('hover', { ref: await this._ref(o) }); }
    async fill(text, o = {}) { return call('type', { ref: await this._ref(o), text: String(text), clear: true }); }
    async pressSequentially(text, o = {}) { return call('type', { ref: await this._ref(o), text: String(text), clear: false, slowly: true }); }
    async type(text, o = {}) { return this.pressSequentially(text, o); }
    async press(key, o = {}) {
      await call('click', { ref: await this._ref(o) });
      return call('press_key', { key });
    }
    async check(o = {}) { return call('set_checked', { ref: await this._ref(o), checked: true }); }
    async uncheck(o = {}) { return call('set_checked', { ref: await this._ref(o), checked: false }); }
    async setChecked(v, o = {}) { return call('set_checked', { ref: await this._ref(o), checked: !!v }); }
    async selectOption(values, o = {}) {
      const list = (Array.isArray(values) ? values : [values]).map((v) => (typeof v === 'object' ? v.label ?? v.value : v));
      return call('select_option', { ref: await this._ref(o), values: list.map(String) });
    }
    async setInputFiles(files, o = {}) {
      const paths = (Array.isArray(files) ? files : [files]).map((f) => path.resolve(f));
      return call('file_upload', { ref: await this._ref({ ...o, state: 'attached' }), paths });
    }
    async scrollIntoViewIfNeeded(o = {}) { return call('scroll', { ref: await this._ref(o) }); }
    async dragTo(target, o = {}) { return call('drag', { startRef: await this._ref(o), endRef: await target._ref(o) }); }
    async waitFor(o = {}) { await this._resolve(o.timeout != null ? o.timeout / 1000 : DEFAULT_TIMEOUT, o.state || 'visible'); }
    async count() { return (await call('resolve', { chain: this.chain, nth: 0, timeout: 0, state: 'attached' })).count; }
    async isVisible() {
      const r = await call('resolve', { chain: this.chain, nth: this._nth, timeout: 0, state: 'visible' });
      return !!(r.ref && r.visible);
    }
    async _read(prop, extra = {}) {
      const r = await this._resolve(DEFAULT_TIMEOUT, 'attached');
      return call('read', { ref: r.ref, prop, ...extra });
    }
    textContent() { return this._read('textContent'); }
    innerText() { return this._read('innerText'); }
    inputValue() { return this._read('inputValue'); }
    isChecked() { return this._read('checked'); }
    getAttribute(name) { return this._read('attribute', { name }); }
    async evaluate(fn, arg) {
      const r = await this._resolve(DEFAULT_TIMEOUT, 'attached');
      const src = arg === undefined ? String(fn) : `(el) => (${fn})(el, ${JSON.stringify(arg)})`;
      return call('evaluate', { ref: r.ref, expression: src });
    }
    // Not Playwright: assertion helper used by generated replay.js.
    async expectToContainText(text, o = {}) {
      const timeout = o.timeout ?? DEFAULT_TIMEOUT;
      const deadline = Date.now() + timeout * 1000;
      let last = '';
      for (;;) {
        try { last = (await this.innerText()) || ''; } catch { last = ''; }
        if (last.replace(/\s+/g, ' ').includes(String(text).replace(/\s+/g, ' '))) return true;
        if (Date.now() > deadline) throw new Error(`Expected ${this} to contain "${text}", got "${last.slice(0, 200)}"`);
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }

  const root = new Locator([]);
  const bySel = (sel) => root.locator(sel);

  const page = {
    async goto(url) { await call('navigate', { url }); return null; },
    async goBack() { await call('back'); return null; },
    async reload() { return page.evaluate('location.reload()').catch(() => {}).then(() => page.waitForTimeout(1500)); },
    async url() { return (await call('info')).url; },
    async title() { return (await call('info')).title; },
    async waitForTimeout(ms) { await new Promise((r) => setTimeout(r, ms)); },
    async waitForLoadState() { await call('wait_for', { seconds: 0.5 }); },
    async waitForURL(match, o = {}) {
      const deadline = Date.now() + (o.timeout ?? 15000);
      for (;;) {
        const u = await page.url();
        const ok = match instanceof RegExp ? match.test(u) : typeof match === 'function' ? match(new URL(u)) : u.includes(match);
        if (ok) return;
        if (Date.now() > deadline) throw new Error(`URL did not match ${match} (now ${u})`);
        await page.waitForTimeout(250);
      }
    },
    async evaluate(fn, arg) {
      const expression = typeof fn === 'function' ? `(${fn})(${arg === undefined ? '' : JSON.stringify(arg)})` : String(fn);
      return call('evaluate', { expression });
    },
    async screenshot(o = {}) {
      const r = await call('screenshot', { fullPage: !!o.fullPage, format: o.type === 'jpeg' ? 'jpeg' : 'png' });
      const buf = Buffer.from(r.data, 'base64');
      if (o.path) fs.writeFileSync(path.resolve(o.path), buf);
      return buf;
    },
    snapshot: (o = {}) => call('snapshot', o),
    // Not Playwright: hand control to the user and wait for Done (see browser_ask_user).
    askUser: (message, o = {}) => call('ask_user', { message, timeout: o.timeout ?? 300, reply: o.reply }, ((o.timeout ?? 300) + 30) * 1000),
    find: (query, o = {}) => call('find', { query, ...o }),
    async bringToFront() {},
    setViewportSize: ({ width, height }) => call('resize', { width, height }),
    handleDialog: (accept = true, promptText) => call('handle_dialog', { accept, promptText }),
    keyboard: {
      press: (key) => call('press_key', { key }),
      type: (text) => call('type', { text: String(text), slowly: true }),
      insertText: (text) => call('type', { text: String(text) }),
    },
    mouse: {
      wheel: (dx, dy) => call('scroll', dy ? { direction: dy > 0 ? 'down' : 'up', amount: Math.abs(dy) } : { direction: dx > 0 ? 'right' : 'left', amount: Math.abs(dx) }),
    },
    locator: (sel) => bySel(sel),
    getByRole: (r, o) => root.getByRole(r, o),
    getByText: (t, o) => root.getByText(t, o),
    getByLabel: (t, o) => root.getByLabel(t, o),
    getByPlaceholder: (t, o) => root.getByPlaceholder(t, o),
    getByTestId: (id) => root.getByTestId(id),
    getByRef: (ref) => new Locator([{ kind: 'ref', value: ref }]),
    click: (sel, o) => bySel(sel).click(o),
    dblclick: (sel, o) => bySel(sel).dblclick(o),
    hover: (sel, o) => bySel(sel).hover(o),
    fill: (sel, v, o) => bySel(sel).fill(v, o),
    type: (sel, v, o) => bySel(sel).type(v, o),
    press: (sel, key, o) => bySel(sel).press(key, o),
    check: (sel, o) => bySel(sel).check(o),
    uncheck: (sel, o) => bySel(sel).uncheck(o),
    selectOption: (sel, v, o) => bySel(sel).selectOption(v, o),
    setInputFiles: (sel, f, o) => bySel(sel).setInputFiles(f, o),
    textContent: (sel) => bySel(sel).textContent(),
    innerText: (sel) => bySel(sel).innerText(),
    inputValue: (sel) => bySel(sel).inputValue(),
    isVisible: (sel) => bySel(sel).isVisible(),
    waitForSelector: (sel, o = {}) => bySel(sel).waitFor(o),
    on() { throw new Error('page.on() is not supported; dialogs are reported by actions — use page.handleDialog(accept).'); },
  };
  return page;
}

// Accepts either a function expression `async (page, params) => {...}` or a plain function body.
export async function runUserCode(code, call, params, timeoutMs) {
  const page = createPage(call);
  const logs = [];
  const fmt = (a) => (typeof a === 'string' ? a : JSON.stringify(a));
  const consoleProxy = {
    log: (...a) => logs.push(a.map(fmt).join(' ')),
    info: (...a) => logs.push(a.map(fmt).join(' ')),
    warn: (...a) => logs.push('WARN ' + a.map(fmt).join(' ')),
    error: (...a) => logs.push('ERROR ' + a.map(fmt).join(' ')),
  };
  const AsyncFunction = (async () => {}).constructor;
  // Drop leading comments (replay.js starts with a header) before detecting a function expression.
  const src = code.trim().replace(/^(\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/))+/, '').trim()
    .replace(/^export\s+default\s+/, '').replace(/;\s*$/, '');
  const isFnExpr = /^(async\s*)?(\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|function\b)/.test(src);
  const fn = isFnExpr
    ? new AsyncFunction('page', 'params', 'console', `return (${src})(page, params);`)
    : new AsyncFunction('page', 'params', 'console', src);
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`code timed out after ${timeoutMs / 1000}s`)), timeoutMs); });
  try {
    const result = await Promise.race([fn(page, params || {}, consoleProxy), timeout]);
    return { result, logs };
  } catch (e) {
    e.logs = logs;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
