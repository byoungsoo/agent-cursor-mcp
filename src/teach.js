// Turns a teach-mode recording into files the agent can read, complete and replay:
//   <playbooks>/<host>/SITE.md               site knowledge (auto section + agent-written notes)
//   <playbooks>/<host>/<name>/playbook.md    human/agent readable steps with TODO(agent) slots
//   <playbooks>/<host>/<name>/replay.js      code for browser_run_code_unsafe (edit P / pass params)
//   <playbooks>/<host>/<name>/steps.json     raw recording
//   <playbooks>/<host>/<name>/screenshots/   NN.jpg per recorded step

import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './protocol.js';

export const PLAYBOOK_DIR = process.env.AGENT_CURSOR_PLAYBOOKS || path.join(STATE_DIR, 'playbooks');
const AUTO_START = '<!-- agent-cursor:auto:start -->';
const AUTO_END = '<!-- agent-cursor:auto:end -->';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9가-힣]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'playbook';
const js = (v) => JSON.stringify(v);
const hostOf = (u) => { try { return new URL(u).host || 'local'; } catch { return 'local'; } };
const pathOf = (u) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };

const ROLES_BY_NAME = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'switch', 'textbox',
  'combobox', 'searchbox', 'heading', 'treeitem', 'listbox', 'menuitemcheckbox', 'menuitemradio', 'img']);

// Most robust locator first.
function locatorFor(t) {
  if (!t) return null;
  if (t.testid) return `page.getByTestId(${js(t.testid)})`;
  const isField = ['input', 'textarea', 'select'].includes(t.tag);
  if (isField && t.label) return `page.getByLabel(${js(t.label)})`;
  if (t.role && ROLES_BY_NAME.has(t.role) && t.name && t.name.length <= 60) {
    return `page.getByRole(${js(t.role)}, { name: ${js(t.name)} })`;
  }
  if (isField && t.placeholder) return `page.getByPlaceholder(${js(t.placeholder)})`;
  if (t.id) return `page.locator(${js('#' + t.id)})`;
  if (t.nameAttr) return `page.locator(${js(`${t.tag}[name="${t.nameAttr}"]`)})`;
  if (t.text && t.text.length <= 60) return `page.getByText(${js(t.text)}).first()`;
  return `page.locator(${js(t.css)})`;
}

const describeTarget = (t) => !t ? 'page' : `${t.role || t.tag}${t.name ? ` "${t.name.slice(0, 60)}"` : t.label ? ` "${t.label}"` : ''}`;

function paramName(t, used) {
  const base = (t.label || t.name || t.placeholder || t.nameAttr || t.id || 'value')
    .replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => (c ? c.toUpperCase() : ''))
    .replace(/^[^A-Za-z_]+/, '');
  let n = (base.charAt(0).toLowerCase() + base.slice(1)).slice(0, 30) || 'value';
  let i = 2;
  while (used.has(n)) n = `${n.replace(/\d+$/, '')}${i++}`;
  used.add(n);
  return n;
}

export function buildPlaybook(rec) {
  const steps = rec.steps || [];
  const firstPage = steps.find((s) => s.type === 'page' || s.url);
  if (!firstPage) throw new Error('The recording has no steps. Ask the user to do the task, then press ■ Stop.');
  const host = hostOf(firstPage.url);
  const hostDir = path.join(PLAYBOOK_DIR, slug(host));
  let dir = path.join(hostDir, slug(rec.name));
  if (fs.existsSync(dir)) dir = `${dir}-${new Date(rec.startedAt).toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
  fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true });

  // screenshots
  const shotFile = {};
  for (const [idx, b64] of Object.entries(rec.shots || {})) {
    const f = `screenshots/${String(Number(idx) + 1).padStart(2, '0')}.jpg`;
    fs.writeFileSync(path.join(dir, f), Buffer.from(b64, 'base64'));
    shotFile[idx] = f;
  }

  const used = new Set();
  const params = []; // { name, example, secret, label }
  const code = [];
  const md = [];
  let n = 0;
  let prevAction = null;

  steps.forEach((s, i) => {
    const shot = shotFile[i] ? `\n   ![step ${i + 1}](${shotFile[i]})` : '';
    const loc = locatorFor(s.target);
    switch (s.type) {
      case 'page': {
        const causedByAction = prevAction && ['click', 'press', 'select'].includes(prevAction.type) && s.t - prevAction.t < 5000;
        if (n === 0 || !causedByAction) {
          code.push(`  await step(${js(`open ${pathOf(s.url)}`)}, () => page.goto(${js(s.url)}));`);
        } else {
          code.push(`  // -> now on ${pathOf(s.url)} (${s.title || 'untitled'})`);
        }
        md.push(`${++n}. **Page** \`${pathOf(s.url)}\` — "${s.title || ''}"  \n   TODO(agent): what this page is for.${shot}`);
        break;
      }
      case 'click':
        code.push(`  await step(${js(`click ${describeTarget(s.target)}`)}, () => ${loc}.click());`);
        md.push(`${++n}. **Click** ${describeTarget(s.target)}${shot}`);
        prevAction = s;
        break;
      case 'fill': {
        const p = paramName(s.target, used);
        params.push({ name: p, example: s.secret ? '' : s.value, secret: s.secret, label: describeTarget(s.target) });
        code.push(`  await step(${js(`fill ${describeTarget(s.target)}`)}, () => ${loc}.fill(P.${p}));`);
        md.push(`${++n}. **Fill** ${describeTarget(s.target)} with \`P.${p}\`${s.secret ? ' (secret — never stored)' : ` (recorded: "${String(s.value).slice(0, 80)}")`}${shot}`);
        break;
      }
      case 'select': {
        const p = paramName(s.target, used);
        params.push({ name: p, example: s.values.length === 1 ? s.values[0] : s.values, label: describeTarget(s.target) });
        code.push(`  await step(${js(`select ${describeTarget(s.target)}`)}, () => ${loc}.selectOption(P.${p}));`);
        md.push(`${++n}. **Select** ${s.values.map((v) => `"${v}"`).join(', ')} in ${describeTarget(s.target)} (\`P.${p}\`)${shot}`);
        prevAction = s;
        break;
      }
      case 'press':
        code.push(loc
          ? `  await step(${js(`press ${s.key} in ${describeTarget(s.target)}`)}, () => ${loc}.press(${js(s.key)}));`
          : `  await step(${js(`press ${s.key}`)}, () => page.keyboard.press(${js(s.key)}));`);
        md.push(`${++n}. **Press** \`${s.key}\`${s.target ? ` in ${describeTarget(s.target)}` : ''}${shot}`);
        prevAction = s;
        break;
      case 'check': {
        const text = (s.text || '').split('\n')[0].slice(0, 120);
        code.push(text
          ? `  await step(${js(`check ${describeTarget(s.target)} shows "${text}"`)}, () => ${loc}.expectToContainText(${js(text)}));`
          : `  await step(${js(`check ${describeTarget(s.target)} is visible`)}, () => ${loc}.waitFor());`);
        md.push(`${++n}. **Check (expected result)** ${describeTarget(s.target)}${text ? ` shows "${text}"` : ' is visible'}${shot}`);
        break;
      }
      case 'note':
        code.push(`  // NOTE from user: ${s.text.replace(/\n/g, ' ')}`);
        md.push(`   > **Note from user:** ${s.text.replace(/\n/g, '\n   > ')}`);
        break;
    }
  });

  const paramLines = params.map((p) => `    ${p.name}: ${p.secret ? "''" : js(p.example)}, // ${p.secret ? 'SECRET — pass at run time, never write it here' : `TODO(agent): describe (${p.label})`}`);
  const replay = `// Replay for "${rec.name}" on ${host}, recorded ${new Date(rec.startedAt).toISOString()} with agent-cursor teach mode.
// Run with browser_run_code_unsafe: { path: "<this file>", params: { ... } } — params override P.
// TODO(agent): one line on what this replays.
async (page, params = {}) => {
  const P = {
${paramLines.join('\n')}
    ...params,
  };
  const log = [];
  const step = async (label, fn) => {
    try { await fn(); log.push('ok   ' + label); }
    catch (e) { log.push('FAIL ' + label + ': ' + e.message); throw new Error(log.join('\\n')); }
  };

${code.join('\n')}

  return log.join('\\n');
}
`;

  const paramTable = params.length
    ? ['| Param | Example | Description |', '|---|---|---|', ...params.map((p) => `| \`${p.name}\` | ${p.secret ? '(secret)' : `\`${String(p.example).slice(0, 60)}\``} | TODO(agent) — ${p.label} |`)].join('\n')
    : '_none_';

  const playbook = `# Playbook: ${rec.name}

- Site: \`${host}\`
- Recorded: ${new Date(rec.startedAt).toISOString()} · ${steps.length} events · ended: ${rec.reason || 'stopped'}
- Files: \`replay.js\` (run with browser_run_code_unsafe), \`steps.json\` (raw), \`screenshots/\`

## Goal

TODO(agent): one or two sentences — what the user achieves with this flow and when to use it.

## Parameters

${paramTable}

## Steps

${md.join('\n')}

## How it works

TODO(agent): what each page is for, what the important controls do, anything that differs between runs.

## Pass / fail

TODO(agent): what proves success (the ✓ Check steps above), and what failure looks like.

## Replay

\`browser_run_code_unsafe\` with \`{ "path": ${js(path.join(dir, 'replay.js'))}, "params": { ... } }\`.
`;

  fs.writeFileSync(path.join(dir, 'replay.js'), replay);
  fs.writeFileSync(path.join(dir, 'playbook.md'), playbook);
  fs.writeFileSync(path.join(dir, 'steps.json'), JSON.stringify({ ...rec, shots: undefined, host }, null, 2));
  const site = updateSite(hostDir, host);
  return { dir, host, files: ['playbook.md', 'replay.js', 'steps.json', `screenshots/ (${Object.keys(shotFile).length})`], site, steps: steps.length };
}

function updateSite(hostDir, host) {
  const pages = new Map();
  const books = [];
  for (const d of fs.readdirSync(hostDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const f = path.join(hostDir, d.name, 'steps.json');
    if (!fs.existsSync(f)) continue;
    const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
    books.push({ dir: d.name, name: rec.name, at: rec.startedAt, n: rec.steps.length });
    for (const s of rec.steps) {
      if (s.type !== 'page') continue;
      const p = pathOf(s.url).split('?')[0];
      if (!pages.has(p)) pages.set(p, { title: s.title, books: new Set() });
      pages.get(p).books.add(d.name);
    }
  }
  const auto = [
    AUTO_START,
    '## Playbooks (auto)',
    ...books.sort((a, b) => a.at - b.at).map((b) => `- [${b.name}](${b.dir}/playbook.md) — ${new Date(b.at).toISOString().slice(0, 10)}, ${b.n} events`),
    '',
    '## Pages seen (auto)',
    ...[...pages].map(([p, v]) => `- \`${p}\` — ${v.title || ''} (${[...v.books].join(', ')})`),
    AUTO_END,
  ].join('\n');

  const file = path.join(hostDir, 'SITE.md');
  let body;
  if (fs.existsSync(file)) {
    const cur = fs.readFileSync(file, 'utf8');
    const a = cur.indexOf(AUTO_START), b = cur.indexOf(AUTO_END);
    body = a >= 0 && b > a ? cur.slice(0, a) + auto + cur.slice(b + AUTO_END.length) : `${cur.trimEnd()}\n\n${auto}\n`;
  } else {
    body = `# ${host}\n\n${auto}\n\n## Site knowledge\n\nTODO(agent): navigation structure, login/SSO quirks, slow pages, naming conventions, gotchas.\nEverything outside the auto markers is preserved on rebuild.\n`;
  }
  fs.writeFileSync(file, body);
  return file;
}

export function listPlaybooks(host) {
  if (!fs.existsSync(PLAYBOOK_DIR)) return [];
  const hosts = fs.readdirSync(PLAYBOOK_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  const want = host ? slug(hostOf(host.includes('://') ? host : `https://${host}`)) : null;
  return hosts
    .filter((h) => !want || h === want || h.includes(want))
    .map((h) => {
      const dir = path.join(PLAYBOOK_DIR, h);
      const books = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory())
        .filter((d) => fs.existsSync(path.join(dir, d.name, 'playbook.md')))
        .map((d) => ({ name: d.name, playbook: path.join(dir, d.name, 'playbook.md'), replay: path.join(dir, d.name, 'replay.js') }));
      return { host: h, site: fs.existsSync(path.join(dir, 'SITE.md')) ? path.join(dir, 'SITE.md') : null, playbooks: books };
    });
}
