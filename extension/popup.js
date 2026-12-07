const $ = (id) => document.getElementById(id);
const HEX = { grey: '#5f6368', blue: '#1a73e8', red: '#d93025', yellow: '#e37400', green: '#188038',
  pink: '#d01884', purple: '#9334e6', cyan: '#007b83', orange: '#e8710a' };

async function refresh() {
  const st = await chrome.runtime.sendMessage({ type: 'status' });
  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.style.background = st.connected ? '#188038' : '#b3261e';
  $('status').replaceChildren(dot, st.connected ? 'Hub connected' : 'Hub not connected');
  $('error').textContent = st.connected ? '' : `${st.error || ''} — run \`npm run install-host\` and reload.`;

  const rows = st.sessions.map((s) => {
    const row = document.createElement('div');
    row.className = 'agent';
    const d = document.createElement('span');
    d.className = 'dot';
    d.style.background = s.paused ? '#9aa0a6' : HEX[s.color];
    const name = document.createElement('span');
    name.className = 'name';
    const state = s.asking ? ' — waiting for you' : s.teaching ? ' — recording' : s.paused ? ' — paused' : '';
    name.textContent = `${s.agent} (${s.tabs} tab${s.tabs === 1 ? '' : 's'})${state}`;
    const btn = document.createElement('button');
    btn.textContent = s.paused ? '▶ Resume' : '⏸ Pause';
    if (s.paused) btn.className = 'resume';
    btn.onclick = async () => { await chrome.runtime.sendMessage({ type: 'pause', session: s.id, paused: !s.paused }); refresh(); };
    row.append(d, name, btn);
    return row;
  });
  if (!rows.length && st.connected) {
    const m = document.createElement('div');
    m.className = 'muted';
    m.textContent = 'No active agents.';
    rows.push(m);
  }
  $('agents').replaceChildren(...rows);
  for (const r of document.querySelectorAll('input[name=wm]')) r.checked = r.value === st.windowMode;
}

for (const r of document.querySelectorAll('input[name=wm]')) {
  r.onchange = () => chrome.runtime.sendMessage({ type: 'setWindowMode', mode: r.value });
}
$('reconnect').onclick = async () => { await chrome.runtime.sendMessage({ type: 'reconnect' }); setTimeout(refresh, 500); };
chrome.commands?.getAll?.((cmds) => {
  const c = cmds.find((x) => x.name === 'toggle-pause');
  if (c) $('shortcut').textContent = c.shortcut || 'not set';
});
refresh();
setInterval(refresh, 1500);
