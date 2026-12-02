// Shared constants and framing helpers.
//
// Topology:
//   MCP client (Claude Code, ...) --stdio--> mcp-server.js --unix socket--> hub.js --native messaging--> Chrome extension
//
// hub.js is launched by Chrome itself (chrome.runtime.connectNative) and only for the extension ID
// listed in the native host manifest's allowed_origins. The unix socket lives in a 0700 directory,
// so only the current OS user can reach it. No TCP port is ever opened.

import os from 'node:os';
import path from 'node:path';

export const HOST_NAME = 'com.agentcursor.hub';
export const STATE_DIR = process.env.AGENT_CURSOR_HOME || path.join(os.homedir(), '.agent-cursor');
export const SOCKET_PATH = path.join(STATE_DIR, 'hub.sock');
export const LOG_PATH = path.join(STATE_DIR, 'hub.log');

// Newline-delimited JSON over a stream. Payloads never contain raw newlines (JSON escapes them).
export function lineReader(stream, onMessage) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      onMessage(msg);
    }
  });
}

export function writeLine(stream, msg) {
  stream.write(JSON.stringify(msg) + '\n');
}

// Chrome native messaging framing: 4-byte little-endian length + UTF-8 JSON.
export function nativeReader(stream, onMessage) {
  let buf = Buffer.alloc(0);
  stream.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len).toString('utf8');
      buf = buf.subarray(4 + len);
      try { onMessage(JSON.parse(body)); } catch { /* ignore malformed */ }
    }
  });
}

export function nativeWrite(stream, msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  stream.write(Buffer.concat([header, body]));
}
