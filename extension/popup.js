const $ = (id) => document.getElementById(id);
async function refresh() {
  const st = await chrome.runtime.sendMessage({ type: 'status' });
  $('status').replaceChildren();
  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.style.background = st.connected ? '#188038' : '#b3261e';
  $('status').append(dot, st.connected ? 'Hub connected' : 'Hub not connected');
  $('error').textContent = st.connected ? '' : (st.error || '') + (st.connected ? '' : ' — run `npm run install-host` and reload.');
  $('sessions').replaceChildren(...st.sessions.map((s) => {
    const li = document.createElement('li');
    li.textContent = `${s.agent} (${s.color}, ${s.tabs} tab${s.tabs === 1 ? '' : 's'})${s.teaching ? ' — recording' : ''}`;
    return li;
  }));
  if (!st.sessions.length && st.connected) $('sessions').textContent = 'No active agents.';
}
$('reconnect').onclick = async () => { await chrome.runtime.sendMessage({ type: 'reconnect' }); setTimeout(refresh, 500); };
refresh();
setInterval(refresh, 1500);
