#!/usr/bin/env node
// Protocol self-test without Chrome: plays the extension's role on the hub's native-messaging stdio,
// then drives two MCP server processes through the real MCP client SDK.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { IS_WINDOWS, SOCKET_PATH, nativeReader, nativeWrite } from '../src/protocol.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cursor-test-'));
const env = { ...process.env, AGENT_CURSOR_HOME: home };
const assert = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } console.log('ok  ', m); };

const hub = spawn(process.execPath, [path.join(root, 'src/hub.js')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
const seen = [];
const ready = new Promise((resolve) => {
  nativeReader(hub.stdout, (msg) => {
    seen.push(msg);
    if (msg.type === 'hub-ready') resolve();
    if (msg.type === 'req') {
      const result = msg.method === 'snapshot'
        ? { url: 'https://example.com/', title: 'Example', elements: [{ ref: 'e1', role: 'link', name: 'More', href: 'https://iana.org' }], text: 'Hello' }
        : msg.method === 'boom' ? undefined
        : { message: `did ${msg.method} for session ${msg.session}`, title: 'Example', url: 'https://example.com/' };
      nativeWrite(hub.stdin, msg.method === 'click' && msg.params.ref === 'bad'
        ? { type: 'res', session: msg.session, id: msg.id, error: 'Unknown ref bad' }
        : { type: 'res', session: msg.session, id: msg.id, result });
    }
  });
});
await ready;
assert(true, 'hub started and announced hub-ready');

if (!IS_WINDOWS) {
  const mode = (p) => (fs.statSync(p).mode & 0o777).toString(8);
  assert(mode(home) === '700', `state dir is 0700 (${mode(home)})`);
  assert(mode(path.join(home, 'hub.sock')) === '600', 'socket is 0600');
} else {
  console.log('ok  ', `named pipe ${SOCKET_PATH}`);
}

async function client(name) {
  const c = new Client({ name, version: '1.0.0' });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(root, 'src/mcp-server.js')], env, stderr: 'inherit',
  }));
  return c;
}

const a = await client('claude-code');
const b = await client('codex');
const tools = (await a.listTools()).tools.map((t) => t.name);
assert(tools.includes('browser_click') && tools.includes('browser_snapshot'), `tools listed (${tools.length})`);

const snap = await a.callTool({ name: 'browser_snapshot', arguments: {} });
assert(snap.content[0].text.includes('[e1] link "More"'), 'snapshot formatted with refs');

const clickB = await b.callTool({ name: 'browser_click', arguments: { ref: 'e1' } });
const opens = seen.filter((m) => m.type === 'session-open');
assert(opens.map((m) => m.agent).join(',') === 'claude-code,codex', 'each MCP client opened its own named session');
const bSession = opens.find((m) => m.agent === 'codex').session;
assert(clickB.content[0].text.includes(`session ${bSession}`), 'responses routed back to the right session');

const bad = await a.callTool({ name: 'browser_click', arguments: { ref: 'bad' } });
assert(bad.isError && bad.content[0].text.includes('Unknown ref'), 'extension errors surface as tool errors');

await b.close();
await new Promise((r) => setTimeout(r, 300));
assert(seen.some((m) => m.type === 'session-close' && m.session === bSession), 'closing a client closes its session');

await a.close();
hub.stdin.end(); // Chrome closing the port
await new Promise((r) => hub.on('exit', r));
if (!IS_WINDOWS) assert(!fs.existsSync(path.join(home, 'hub.sock')), 'hub removes its socket on exit');
fs.rmSync(home, { recursive: true, force: true });
console.log('\nall protocol tests passed');
