import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

// Usage: npm run e2e   (needs: npm install --no-save playwright && npx playwright install chromium)
import os from 'node:os';
import { fileURLToPath } from 'node:url';
if (process.platform === 'win32') {
  console.error('e2e.mjs registers the test host via a user-data-dir manifest, which Chrome only honours on macOS/Linux. Use npm test on Windows.');
  process.exit(0);
}
const PROJ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cursor-e2e-'));
const req = createRequire(import.meta.url);
const { Client } = req('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = req('@modelcontextprotocol/sdk/client/stdio.js');
const home = path.join(OUT, 'state2'); fs.rmSync(home, { recursive: true, force: true });
const udd = path.join(OUT, 'udd2'); fs.rmSync(udd, { recursive: true, force: true });
const env = { ...process.env, AGENT_CURSOR_HOME: home };
const mf = JSON.parse(fs.readFileSync(path.join(PROJ, 'extension/manifest.json'), 'utf8'));
const extId = [...crypto.createHash('sha256').update(Buffer.from(mf.key, 'base64')).digest('hex').slice(0, 32)].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');
const launcher = path.join(OUT, 'hub-launcher2');
fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${PROJ}/src/hub.js" "$@"\n`, { mode: 0o755 });
fs.mkdirSync(path.join(udd, 'NativeMessagingHosts'), { recursive: true });
fs.writeFileSync(path.join(udd, 'NativeMessagingHosts', 'com.agentcursor.hub.json'), JSON.stringify({ name: 'com.agentcursor.hub', description: 'e2e', path: launcher, type: 'stdio', allowed_origins: [`chrome-extension://${extId}/`] }));
const upFile = path.join(OUT, 'upload.txt'); fs.writeFileSync(upFile, 'hello upload');

const PAGE = `<!doctype html><title>Kitchen Sink</title>
<h1>Sink</h1>
<button id="al" onclick="document.getElementById('r').textContent = confirm('Really?') ? 'confirmed' : 'cancelled'">Ask</button>
<button id="lg" onclick="console.log('hello from page', 42); console.error('bad thing'); fetch('/api/data?x=1',{method:'POST',body:'{&quot;q&quot;:1}'}).then(r=>r.json()).then(j=>document.getElementById('r').textContent='api:'+j.ok)">Log and fetch</button>
<input type="file" id="f" onchange="document.getElementById('r').textContent='file:'+this.files[0].name">
<button id="pick" onclick="document.getElementById('f2').click()">Choose file</button><input type="file" id="f2" style="display:none" onchange="document.getElementById('r').textContent='file2:'+this.files[0].name">
<div id="src" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','dragged!')" style="width:80px;height:40px;background:#cde">Drag me</div>
<div id="dst" ondragover="event.preventDefault()" ondrop="event.preventDefault(); const f=event.dataTransfer.files[0]; document.getElementById('r').textContent='drop:'+(f?f.name:event.dataTransfer.getData('text/plain'))" style="width:160px;height:60px;border:2px dashed #888">Drop zone</div>
<label>City <input id="city" placeholder="Where?"></label>
<label><input type="checkbox" id="tos"> Accept terms</label>
<button data-testid="save" onclick="document.getElementById('r').textContent='saved '+document.getElementById('city').value+' '+document.getElementById('tos').checked">Save</button>
<p id="r">-</p><p>viewport <span id="vw"></span></p><script>setInterval(()=>vw.textContent=innerWidth,200)</script>
<a href="/done" target="_blank">Open receipt</a>`;
const srv = http.createServer((q, r) => {
  if (q.url.startsWith('/api/')) { r.setHeader('content-type', 'application/json'); r.end('{"ok":true,"n":7}'); return; }
  r.setHeader('content-type', 'text/html');
  r.end(q.url === '/done' ? '<title>Done</title><h2 id="msg">Thanks, order placed</h2>' : q.url === '/shop' ? `<title>Shop</title><label>Qty <input id="qty"></label><select id="sz"><option>S</option><option>M</option></select><button onclick="location='/done'">Place order</button>` : PAGE);
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${srv.address().port}`;

const ctx = await chromium.launchPersistentContext(udd, { headless: true, channel: 'chromium', env, args: [`--disable-extensions-except=${PROJ}/extension`, `--load-extension=${PROJ}/extension`] });
for (const p of ctx.pages()) p.on('dialog', () => {}); ctx.on('page', (p) => p.on('dialog', () => {}));
let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
for (let i = 0; i < 50 && !fs.existsSync(path.join(home, 'hub.sock')); i++) await new Promise((r) => setTimeout(r, 200));

const c = new Client({ name: 'claude-code', version: '1' });
await c.connect(new StdioClientTransport({ command: process.execPath, args: [`${PROJ}/src/mcp-server.js`], env, stderr: 'inherit' }));
const tools = (await c.listTools()).tools;
console.log('TOOLS', tools.length, tools.map((t) => `${t.name}${t.annotations?.readOnlyHint ? '(ro)' : ''}`).join(' '));
let fails = 0;
const call = async (name, args = {}, expect) => {
  const r = await c.callTool({ name, arguments: args });
  const t = r.content.map((x) => x.type === 'text' ? x.text : `<${x.type}>`).join('\n');
  const ok = expect ? (typeof expect === 'function' ? expect(t, r) : t.includes(expect)) : !r.isError;
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(args).slice(0, 90)}\n     ${t.replace(/\n/g, '\n     ').slice(0, ok ? 300 : 1500)}`);
  return t;
};
const refOf = (t, re) => t.match(re)?.[1];

let s = await call('browser_navigate', { url: base });
await call('browser_find', { query: 'drop' }, 'Drop zone');
// dialog
await call('browser_click', { ref: refOf(s, /\[(e\d+)\] button "Ask"/) }, 'confirm dialog opened');
await call('browser_snapshot', {}, 'Open dialog');
await call('browser_handle_dialog', { accept: true }, 'Accepted confirm');
await call('browser_evaluate', { function: '() => document.getElementById("r").textContent' }, 'confirmed');
// console + network
await call('browser_click', { ref: refOf(s, /\[(e\d+)\] button "Log and fetch"/) });
await call('browser_wait_for', { text: 'api:true' });
await call('browser_console_messages', {}, (t) => t.includes('hello from page 42') && t.includes('[error] bad thing'));
await call('browser_console_messages', { level: 'error' }, (t) => !t.includes('hello'));
const nl = await call('browser_network_requests', {}, '/api/data?x=1');
await call('browser_network_request', { index: Number(nl.match(/#(\d+) POST/)[1]) }, (t) => t.includes('{"ok":true,"n":7}') && t.includes('{"q":1}'));
// upload direct + via chooser
await call('browser_file_upload', { ref: refOf(s, /\[(e\d+)\] textbox[^\n]*type=file|\[(e\d+)\] [^\n]*type=file/) || 'e3', paths: [upFile] });
await call('browser_evaluate', { function: 'document.getElementById("r").textContent' }, 'file:upload.txt');
await call('browser_file_upload', { ref: refOf(s, /\[(e\d+)\] button "Choose file"/), paths: [upFile] });
await call('browser_evaluate', { function: 'document.getElementById("r").textContent' }, 'file2:upload.txt');
// drag & drop
s = await call('browser_snapshot');
const f = await call('browser_find', { query: 'Drag me' });
const g = await call('browser_find', { query: 'Drop zone' });
await call('browser_drag', { startRef: refOf(f, /\[(e\d+)\]/), endRef: refOf(g, /\[(e\d+)\]/) }, 'HTML5');
await call('browser_evaluate', { function: 'document.getElementById("r").textContent' }, 'drop:dragged!');
await call('browser_drop', { ref: refOf(g, /\[(e\d+)\]/), paths: [upFile] });
await call('browser_evaluate', { function: 'document.getElementById("r").textContent' }, 'drop:upload.txt');
// target=_blank link: the new tab joins the agent's group and becomes current
const rl = await call('browser_find', { query: 'Open receipt' });
await call('browser_click', { ref: refOf(rl, /\[(e\d+)\] link/) }, (t) => t.includes('opened a new tab [1]') && t.includes('URL: ' + base + '/done'));
await call('browser_evaluate', { function: 'document.getElementById("msg").textContent' }, 'order placed');
await call('browser_tabs', { action: 'list' }, (t) => t.includes('[1]') && t.includes('/done'));
await call('browser_tabs', { action: 'close', index: 1 });
await call('browser_tabs', { action: 'select', index: 0 }, 'Kitchen Sink');
// resize
await call('browser_resize', { width: 800, height: 600 });
await call('browser_evaluate', { function: 'innerWidth' }, '800');
await call('browser_resize', { reset: true });
// screenshot element + file
await call('browser_take_screenshot', { ref: refOf(g, /\[(e\d+)\]/), filename: path.join(OUT, 'el.png') }, 'Saved');
// run code with locators
await call('browser_run_code_unsafe', { code: `async (page) => {
  await page.getByLabel('City').fill('Seoul');
  await page.getByRole('checkbox', { name: 'Accept terms' }).check();
  await page.getByTestId('save').click();
  await page.locator('#r').expectToContainText('saved Seoul true');
  console.log('title is', await page.title());
  return await page.locator('#r').textContent();
}` }, (t) => t.includes('saved Seoul true') && t.includes('title is Kitchen Sink'));
await call('browser_run_code_unsafe', { code: `await page.locator('text=Nope-not-here').click({ timeout: 1 })` }, (t) => t.includes('not visible after 1s'));

// teach mode: Playwright plays the user in the agent tab
await call('browser_navigate', { url: base + '/shop' });
await call('agent_cursor_teach', { action: 'start', name: 'Place order' }, 'Recording "Place order"');
await call('browser_click', { ref: 'e1' }, 'recording a teach session');
const tab = ctx.pages().find((p) => p.url().endsWith('/shop'));
await tab.waitForTimeout(500);
await tab.fill('#qty', '3'); await tab.press('#qty', 'Tab');
await tab.selectOption('#sz', 'M');
await tab.click('text=Place order');
await tab.waitForURL(/done/); await tab.waitForTimeout(800);
// Note + Check + Stop through the recorder toolbar (shadow DOM, closed) -> click by position via its host
const host = tab.locator('agent-cursor-recorder');
await host.waitFor({ state: 'attached' });
const hb = await host.boundingBox();
console.log('toolbar box', JSON.stringify(hb));
await call('agent_cursor_teach', { action: 'status' }, '"recording": true');
// Use buttons: row2 buttons are at left side of toolbar; get positions via elementFromPoint is not possible in closed shadow, so drive via keyboard-free approach: evaluate dispatch is untrusted -> use mouse
const bar = hb; // toolbar anchored bottom-right
const btnY = bar.y + 8 + 18 + 6 + 12; // padding + row + gap + half button
await tab.mouse.click(bar.x + 10 + 30, btnY); // ✎ Note
await tab.waitForTimeout(200);
await tab.keyboard.type('Order confirmation appears after placing');
const hb2 = await host.boundingBox();
await tab.mouse.click(hb2.x + 10 + 30, hb2.y + hb2.height - 8 - 16 - 6 - 12); // Save note (above hint line approx)
await tab.waitForTimeout(300);
const hb3 = await host.boundingBox();
await tab.mouse.click(hb3.x + 10 + 100, hb3.y + 8 + 18 + 6 + 12); // ✓ Check
await tab.waitForTimeout(200);
await tab.click('#msg');
await tab.waitForTimeout(900);
const st = await call('agent_cursor_teach', { action: 'status' });
await call('agent_cursor_teach', { action: 'build' }, 'Built playbook');
await call('agent_cursor_teach', { action: 'list', host: '127.0.0.1' }, 'place-order');
const dir = fs.readdirSync(path.join(home, 'playbooks')).map((h) => path.join(home, 'playbooks', h, 'place-order'))[0];
console.log('\n=== replay.js ===\n' + fs.readFileSync(path.join(dir, 'replay.js'), 'utf8'));
console.log('=== playbook.md (head) ===\n' + fs.readFileSync(path.join(dir, 'playbook.md'), 'utf8').slice(0, 1600));
console.log('screenshots', fs.readdirSync(path.join(dir, 'screenshots')));
// replay it with different params
await call('browser_run_code_unsafe', { path: path.join(dir, 'replay.js'), params: { qty: '5' } }, (t) => !t.includes('FAIL') && t.includes('ok   check'));
await call('browser_evaluate', { function: 'location.pathname' }, '/done');
console.log('\nFAILS:', fails);
process.exitCode = fails ? 1 : 0;
await c.close(); await ctx.close(); srv.close();
