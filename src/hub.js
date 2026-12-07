#!/usr/bin/env node
// Native messaging host. Chrome starts this process when the extension calls connectNative().
// It multiplexes any number of MCP server processes (one per agent) onto the single extension port.

import fs from 'node:fs';
import net from 'node:net';
import {
  IS_WINDOWS, STATE_DIR, SOCKET_PATH, LOG_PATH,
  lineReader, writeLine, nativeReader, nativeWrite,
} from './protocol.js';

fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
if (!IS_WINDOWS) fs.chmodSync(STATE_DIR, 0o700);

const logStream = fs.createWriteStream(LOG_PATH, { flags: 'a', mode: 0o600 });
const log = (...a) => logStream.write(`${new Date().toISOString()} [hub ${process.pid}] ${a.join(' ')}\n`);

const toExtension = (msg) => nativeWrite(process.stdout, msg);

let nextSession = 1;
const sessions = new Map(); // sessionId -> socket

function shutdown(reason) {
  log('shutdown:', reason);
  for (const sock of sessions.values()) sock.destroy();
  try { server.close(); } catch {}
  try { if (ownSocket && !IS_WINDOWS) fs.unlinkSync(SOCKET_PATH); } catch {}
  setTimeout(() => process.exit(0), 50);
}

// Messages from the extension.
nativeReader(process.stdin, (msg) => {
  if (msg.type === 'res' || msg.type === 'event') {
    const sock = sessions.get(msg.session);
    if (sock) writeLine(sock, msg);
  } else if (msg.type === 'ping') {
    toExtension({ type: 'pong' });
  }
});
process.stdin.on('end', () => shutdown('extension disconnected'));
process.stdin.on('error', () => shutdown('stdin error'));

let ownSocket = false;
const server = net.createServer((sock) => {
  const session = nextSession++;
  let opened = false;
  lineReader(sock, (msg) => {
    if (msg.type === 'hello' && !opened) {
      opened = true;
      sessions.set(session, sock);
      const agent = String(msg.agent || 'agent').slice(0, 40);
      log('session open', session, agent);
      const windowMode = ['separate', 'current'].includes(msg.options?.windowMode) ? msg.options.windowMode : undefined;
      toExtension({ type: 'session-open', session, agent, options: { windowMode } });
      writeLine(sock, { type: 'welcome', session });
    } else if (msg.type === 'req' && opened) {
      toExtension({ type: 'req', session, id: msg.id, method: msg.method, params: msg.params || {} });
    }
  });
  sock.on('close', () => {
    if (!sessions.delete(session)) return;
    log('session close', session);
    toExtension({ type: 'session-close', session });
  });
  sock.on('error', () => {});
});

function listen() {
  server.listen(SOCKET_PATH, () => {
    ownSocket = true;
    if (!IS_WINDOWS) fs.chmodSync(SOCKET_PATH, 0o600);
    log('listening on', SOCKET_PATH);
    toExtension({ type: 'hub-ready', pid: process.pid });
  });
}

server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') return shutdown(`server error ${err.message}`);
  // Either a stale socket file or another live hub (e.g. a second Chrome profile).
  const probe = net.createConnection(SOCKET_PATH);
  probe.on('connect', () => {
    probe.destroy();
    log('another hub is already serving', SOCKET_PATH);
    toExtension({ type: 'hub-busy' });
    shutdown('socket in use by another hub');
  });
  probe.on('error', () => {
    // Unix: a stale socket file from a crashed hub. (Windows pipes vanish with their owner.)
    if (!IS_WINDOWS) { try { fs.unlinkSync(SOCKET_PATH); } catch {} }
    setTimeout(listen, IS_WINDOWS ? 300 : 0);
  });
});

listen();
