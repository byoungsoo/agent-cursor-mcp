#!/usr/bin/env node
// Registers hub.js as a Chrome Native Messaging host for the Agent Cursor extension (macOS / Linux).
//   node scripts/install.js            install
//   node scripts/install.js --uninstall

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_NAME } from '../src/protocol.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));
const der = Buffer.from(manifest.key, 'base64');
const extId = [...crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)]
  .map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');

const home = os.homedir();
const browserDirs = process.platform === 'darwin'
  ? ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge']
      .map((d) => path.join(home, 'Library/Application Support', d))
  : process.platform === 'linux'
    ? ['google-chrome', 'google-chrome-beta', 'chromium', 'BraveSoftware/Brave-Browser', 'microsoft-edge']
        .map((d) => path.join(home, '.config', d))
    : null;
if (!browserDirs) {
  console.error('Windows needs a registry entry; see README.');
  process.exit(1);
}

const uninstall = process.argv.includes('--uninstall');
const launcher = path.join(root, 'bin', 'hub-launcher');

if (uninstall) {
  for (const d of browserDirs) {
    const f = path.join(d, 'NativeMessagingHosts', `${HOST_NAME}.json`);
    if (fs.existsSync(f)) { fs.unlinkSync(f); console.log('removed', f); }
  }
  process.exit(0);
}

// Chrome starts native hosts with a minimal PATH, so pin the absolute node binary.
fs.mkdirSync(path.dirname(launcher), { recursive: true });
fs.writeFileSync(launcher,
  `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, 'src/hub.js')}" "$@"\n`, { mode: 0o755 });

const hostManifest = {
  name: HOST_NAME,
  description: 'Agent Cursor hub',
  path: launcher,
  type: 'stdio',
  allowed_origins: [`chrome-extension://${extId}/`],
};

let installed = 0;
for (const d of browserDirs) {
  // Always install for Google Chrome; others only if the browser exists.
  if (!fs.existsSync(d) && !d.endsWith('Google/Chrome') && !d.endsWith('google-chrome')) continue;
  const dir = path.join(d, 'NativeMessagingHosts');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${HOST_NAME}.json`);
  fs.writeFileSync(f, JSON.stringify(hostManifest, null, 2) + '\n');
  console.log('wrote', f);
  installed++;
}

console.log(`
Extension ID : ${extId}
Launcher     : ${launcher}

Next steps
  1. chrome://extensions -> Developer mode ON -> "Load unpacked" -> ${path.join(root, 'extension')}
     (the ID shown there must be ${extId})
  2. Register the MCP server with your agent, e.g. Claude Code:
       claude mcp add agent-cursor -s user -- "${process.execPath}" "${path.join(root, 'src/mcp-server.js')}"
`);
if (!installed) process.exit(1);
