#!/usr/bin/env node
// Registers hub.js as a Chrome Native Messaging host for the Agent Cursor extension.
//   node scripts/install.js            install
//   node scripts/install.js --uninstall
//
// macOS / Linux: writes <browser config>/NativeMessagingHosts/com.agentcursor.hub.json
// Windows:       writes the manifest under %LOCALAPPDATA%\agent-cursor and points
//                HKCU\Software\<browser>\NativeMessagingHosts\com.agentcursor.hub at it.

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_NAME, IS_WINDOWS, STATE_DIR } from '../src/protocol.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));
const der = Buffer.from(manifest.key, 'base64');
const extId = [...crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)]
  .map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');

const uninstall = process.argv.includes('--uninstall');
const home = os.homedir();
const launcher = path.join(root, 'bin', IS_WINDOWS ? 'hub-launcher.bat' : 'hub-launcher');
const hostManifest = () => ({
  name: HOST_NAME,
  description: 'Agent Cursor hub',
  path: launcher,
  type: 'stdio',
  allowed_origins: [`chrome-extension://${extId}/`],
});

function writeLauncher() {
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  // Chrome starts native hosts with a minimal environment, so pin the absolute node binary.
  if (IS_WINDOWS) {
    fs.writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "${path.join(root, 'src', 'hub.js')}" %*\r\n`);
  } else {
    fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, 'src/hub.js')}" "$@"\n`, { mode: 0o755 });
  }
}

function nextSteps(registered) {
  const node = process.execPath;
  const server = path.join(root, 'src', 'mcp-server.js');
  console.log(`
Registered for: ${registered.join(', ')}
Extension ID  : ${extId}
Launcher      : ${launcher}

Next steps
  1. chrome://extensions -> Developer mode ON -> "Load unpacked" -> ${path.join(root, 'extension')}
     (the ID shown there must be ${extId})
  2. Register the MCP server with your agent, e.g. Claude Code:
       claude mcp add agent-cursor -s user -- "${node}" "${server}"
`);
}

// ---------------- Windows ----------------

const WIN_KEYS = {
  'Google Chrome': 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
  'Microsoft Edge': 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts',
  'Brave': 'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts',
  'Chromium': 'HKCU\\Software\\Chromium\\NativeMessagingHosts',
};
const reg = (...args) => execFileSync('reg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

function installWindows() {
  writeLauncher();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const manifestPath = path.join(STATE_DIR, `${HOST_NAME}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify(hostManifest(), null, 2) + '\r\n');
  console.log('wrote', manifestPath);
  const done = [];
  for (const [browser, base] of Object.entries(WIN_KEYS)) {
    const key = `${base}\\${HOST_NAME}`;
    try {
      reg('add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f');
      console.log('registry', key);
      done.push(browser);
    } catch (e) {
      console.error(`could not write ${key}: ${String(e.stderr || e.message).trim()}`);
    }
  }
  if (!done.length) process.exit(1);
  nextSteps(done);
}

function uninstallWindows() {
  for (const base of Object.values(WIN_KEYS)) {
    const key = `${base}\\${HOST_NAME}`;
    try { reg('delete', key, '/f'); console.log('removed', key); } catch { /* not present */ }
  }
  const manifestPath = path.join(STATE_DIR, `${HOST_NAME}.json`);
  if (fs.existsSync(manifestPath)) { fs.unlinkSync(manifestPath); console.log('removed', manifestPath); }
}

// ---------------- macOS / Linux ----------------

const BROWSER_DIRS = process.platform === 'darwin'
  ? ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge']
      .map((d) => path.join(home, 'Library/Application Support', d))
  : ['google-chrome', 'google-chrome-beta', 'chromium', 'BraveSoftware/Brave-Browser', 'microsoft-edge']
      .map((d) => path.join(home, '.config', d));
const isChrome = (d) => d.endsWith(path.join('Google', 'Chrome')) || d.endsWith('google-chrome');

function installUnix() {
  writeLauncher();
  const done = [];
  for (const d of BROWSER_DIRS) {
    // Always install for Google Chrome; other browsers only if they exist.
    if (!fs.existsSync(d) && !isChrome(d)) continue;
    const dir = path.join(d, 'NativeMessagingHosts');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `${HOST_NAME}.json`);
    fs.writeFileSync(f, JSON.stringify(hostManifest(), null, 2) + '\n');
    console.log('wrote', f);
    done.push(path.basename(d));
  }
  if (!done.length) process.exit(1);
  nextSteps(done);
}

function uninstallUnix() {
  for (const d of BROWSER_DIRS) {
    const f = path.join(d, 'NativeMessagingHosts', `${HOST_NAME}.json`);
    if (fs.existsSync(f)) { fs.unlinkSync(f); console.log('removed', f); }
  }
}

if (IS_WINDOWS) (uninstall ? uninstallWindows : installWindows)();
else (uninstall ? uninstallUnix : installUnix)();
