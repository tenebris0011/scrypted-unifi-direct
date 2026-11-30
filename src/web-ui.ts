/** Single-file management UI served at `/`. It only talks to the JSON API, so
 * everything it does is also scriptable with curl. */
export const WEB_UI_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>UniFi Direct</title>
<style>
:root { --bg:#f6f7f9; --card:#fff; --fg:#1d2330; --muted:#667085; --line:#e4e7ec; --accent:#1570ef; --ok:#12b76a; --bad:#f04438; }
@media (prefers-color-scheme: dark) { :root { --bg:#0f1218; --card:#171b24; --fg:#e6e9ef; --muted:#98a2b3; --line:#2a303c; --accent:#53a1ff; } }
* { box-sizing:border-box; }
body { margin:0; font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--fg); }
header { display:flex; align-items:center; gap:12px; padding:14px 20px; border-bottom:1px solid var(--line); background:var(--card); position:sticky; top:0; z-index:2; }
header h1 { font-size:17px; margin:0; flex:1; }
main { padding:20px; max-width:1200px; margin:0 auto; }
.muted { color:var(--muted); }
.grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(320px,1fr)); gap:16px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
.card img { width:100%; aspect-ratio:16/9; object-fit:cover; background:#000; display:block; }
.card .body { padding:12px 14px; }
.row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.pill { font-size:12px; padding:1px 8px; border-radius:99px; border:1px solid var(--line); }
.pill.on { background:var(--ok); color:#fff; border-color:var(--ok); }
.pill.off { background:var(--bad); color:#fff; border-color:var(--bad); }
.pill.motion { background:#f79009; color:#fff; border-color:#f79009; }
code { font-size:12px; word-break:break-all; user-select:all; }
button { font:inherit; border:1px solid var(--line); background:var(--card); color:var(--fg); border-radius:7px; padding:6px 12px; cursor:pointer; }
button.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
button.danger { color:var(--bad); }
input, select, textarea { font:inherit; color:var(--fg); background:var(--bg); border:1px solid var(--line); border-radius:6px; padding:6px 8px; width:100%; }
textarea { min-height:60px; font-family:ui-monospace,monospace; font-size:12px; }
dialog { border:1px solid var(--line); border-radius:12px; background:var(--card); color:var(--fg); width:min(760px,95vw); max-height:90vh; padding:0; }
dialog::backdrop { background:rgba(0,0,0,.45); }
dialog .head { display:flex; align-items:center; padding:14px 18px; border-bottom:1px solid var(--line); position:sticky; top:0; background:var(--card); }
dialog .head h2 { margin:0; font-size:16px; flex:1; }
dialog .content { padding:8px 18px 18px; }
fieldset { border:1px solid var(--line); border-radius:8px; margin:14px 0 0; padding:8px 12px 12px; }
legend { font-weight:600; padding:0 6px; }
.field { margin-top:10px; }
.field label { display:block; font-weight:500; margin-bottom:3px; }
.field .desc { font-size:12px; color:var(--muted); margin-top:3px; }
.checks { display:flex; gap:12px; flex-wrap:wrap; }
.checks label { display:flex; gap:4px; align-items:center; font-weight:400; }
.checks input, .field input[type=checkbox] { width:auto; }
#log { font-family:ui-monospace,monospace; font-size:12px; max-height:200px; overflow:auto; background:var(--card); border:1px solid var(--line); border-radius:8px; padding:8px 10px; margin-top:20px; }
.err { color:var(--bad); white-space:pre-wrap; }
</style>
</head>
<body>
<header>
  <h1>UniFi Direct</h1>
  <span id="status" class="muted"></span>
  <button class="primary" id="addBtn">Add camera</button>
</header>
<main>
  <div id="cams" class="grid"></div>
  <div id="log"><span class="muted">Events will appear here.</span></div>
</main>

<dialog id="settingsDlg">
  <div class="head"><h2 id="settingsTitle">Settings</h2><button id="settingsClose">Close</button></div>
  <div class="content"><div id="settingsErr" class="err"></div><form id="settingsForm"></form></div>
</dialog>

<dialog id="addDlg">
  <div class="head"><h2>Add camera</h2><button id="addClose">Close</button></div>
  <div class="content">
    <form id="addForm">
      <div class="field"><label>Camera IP / host</label><input name="host" required placeholder="192.168.1.50"></div>
      <div class="field"><label>Username</label><input name="username" required placeholder="ubnt"></div>
      <div class="field"><label>Password</label><input name="password" type="password" required></div>
      <div class="field"><label>Name (optional)</label><input name="name"></div>
      <div id="addErr" class="err"></div>
      <div class="field"><button class="primary" type="submit">Add</button></div>
    </form>
  </div>
</dialog>

<script>
let token = null;
try { token = localStorage.getItem('unifiDirectToken'); } catch (e) {}
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const withToken = u => token ? u + (u.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token) : u;

async function api(path, opts = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  if (res.status === 401) {
    token = prompt('API token');
    try { localStorage.setItem('unifiDirectToken', token || ''); } catch (e) {}
    if (token) return api(path, opts);
    throw new Error('unauthorized');
  }
  const text = await res.text();
  const body = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    const msg = body && body.errors ? Object.entries(body.errors).map(([k, v]) => k + ': ' + v).join('\n') : (body && body.error) || res.statusText;
    throw new Error(msg);
  }
  return body;
}

async function refresh() {
  try {
    const [st, cams] = await Promise.all([api('/api/status'), api('/api/cameras')]);
    $('#status').textContent = 'emulator ' + st.emulator + ' · ' + st.camerasConnected + '/' + st.camerasKnown + ' connected';
    renderCams(cams);
  } catch (e) { $('#status').textContent = 'error: ' + e.message; }
}

function renderCams(cams) {
  const el = $('#cams');
  if (!cams.length) { el.innerHTML = '<p class="muted">No cameras yet. Use “Add camera”, or list them in config.json.</p>'; return; }
  el.innerHTML = cams.map(c => '<div class="card" data-id="' + esc(c.id) + '">' +
    '<img loading="lazy" alt="" src="' + esc(withToken(c.snapshot + '?width=640&t=' + Date.now())) + '">' +
    '<div class="body">' +
      '<div class="row"><strong style="flex:1">' + esc(c.name) + '</strong>' +
        '<span class="pill ' + (c.online ? 'on' : 'off') + '">' + (c.online ? 'online' : 'offline') + '</span>' +
        (c.motion ? '<span class="pill motion">motion</span>' : '') + '</div>' +
      '<div class="muted">' + esc(c.host) + ' · ' + esc(c.mac || 'mac unknown') + '</div>' +
      c.streams.map(s => '<div style="margin-top:6px"><span class="muted">' + esc(s.name) + (s.audio ? ' + ' + esc(s.audio) : '') + '</span><br><code>' + esc(s.url) + '</code></div>').join('') +
      '<div class="row" style="margin-top:10px">' +
        '<button data-act="settings">Settings</button>' +
        '<button data-act="snap">Open snapshot</button>' +
        '<button class="danger" data-act="remove">Remove</button>' +
      '</div>' +
    '</div></div>').join('');
}

$('#cams').addEventListener('click', async ev => {
  const btn = ev.target.closest('button'); if (!btn) return;
  const id = btn.closest('.card').dataset.id;
  if (btn.dataset.act === 'settings') openSettings(id);
  if (btn.dataset.act === 'snap') window.open(withToken('/api/cameras/' + encodeURIComponent(id) + '/snapshot.jpg'), '_blank');
  if (btn.dataset.act === 'remove' && confirm('Remove this camera? Its stored settings and zones are deleted.')) {
    try { await api('/api/cameras/' + encodeURIComponent(id), { method: 'DELETE' }); refresh(); } catch (e) { alert(e.message); }
  }
});

let current = null;
async function openSettings(id) {
  current = id;
  $('#settingsErr').textContent = '';
  $('#settingsForm').innerHTML = '<p class="muted">Loading…</p>';
  $('#settingsTitle').textContent = 'Settings';
  $('#settingsDlg').showModal();
  try { renderSettings(await api('/api/cameras/' + encodeURIComponent(id) + '/settings')); }
  catch (e) { $('#settingsErr').textContent = e.message; $('#settingsForm').innerHTML = ''; }
}

function fieldHtml(s) {
  const id = 'f_' + btoa(unescape(encodeURIComponent(s.key))).replace(/[^a-z0-9]/gi, '');
  const ro = s.readonly ? ' disabled' : '';
  let input;
  if (s.type === 'button') {
    input = '<button type="button" data-button="' + esc(s.key) + '">' + esc(s.title) + '</button>';
  } else if (s.type === 'boolean') {
    input = '<input type="checkbox" id="' + id + '" data-key="' + esc(s.key) + '" data-type="boolean"' + (s.value ? ' checked' : '') + ro + '>';
  } else if (s.multiple && s.choices && !s.combobox) {
    const vals = Array.isArray(s.value) ? s.value.map(String) : [];
    input = '<div class="checks" data-key="' + esc(s.key) + '" data-type="multi">' + s.choices.map(c =>
      '<label><input type="checkbox" value="' + esc(c) + '"' + (vals.includes(String(c)) ? ' checked' : '') + ro + '>' + esc(c) + '</label>').join('') + '</div>';
  } else if (s.multiple) {
    const vals = Array.isArray(s.value) ? s.value : [];
    input = '<input id="' + id + '" data-key="' + esc(s.key) + '" data-type="list" value="' + esc(vals.join(', ')) + '"' + ro + '>';
  } else if (s.choices && s.choices.length) {
    input = '<select id="' + id + '" data-key="' + esc(s.key) + '"' + ro + '>' + s.choices.map(c =>
      '<option' + (String(c) === String(s.value) ? ' selected' : '') + '>' + esc(c) + '</option>').join('') + '</select>';
  } else if (s.type === 'clippath') {
    input = '<textarea id="' + id + '" data-key="' + esc(s.key) + '"' + ro + '>' + esc(s.value || '[]') + '</textarea>';
  } else {
    const type = s.type === 'password' ? 'password' : (s.type === 'number' || s.type === 'integer') ? 'number' : 'text';
    const range = s.range ? ' min="' + s.range[0] + '" max="' + s.range[1] + '"' : '';
    const ph = s.placeholder ? ' placeholder="' + esc(s.placeholder) + '"' : '';
    input = '<input id="' + id + '" type="' + type + '" data-key="' + esc(s.key) + '" data-type="' + esc(s.type || 'string') + '"' + range + ph + ' value="' + esc(s.value ?? '') + '"' + ro + '>';
  }
  const label = s.type === 'button' ? '' : '<label for="' + id + '">' + esc(s.title || s.key) + '</label>';
  let desc = s.description ? '<div class="desc">' + esc(s.description) + '</div>' : '';
  if (s.type === 'clippath') desc += '<div class="desc">JSON list of [x, y] points, each 0–1 (fraction of the frame).</div>';
  return '<div class="field">' + label + input + desc + '</div>';
}

function renderSettings(settings) {
  const groups = new Map();
  for (const s of settings) {
    const g = s.group || 'General';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(s);
  }
  const status = settings.find(s => s.key === 'status');
  if (status) $('#settingsTitle').textContent = status.value;
  let html = '';
  for (const [g, list] of groups)
    html += '<fieldset><legend>' + esc(g) + '</legend>' + list.filter(s => s.key !== 'status').map(fieldHtml).join('') + '</fieldset>';
  html += '<div class="field row"><button class="primary" type="submit">Save changes</button><span class="muted">Only changed fields are sent.</span></div>';
  const form = $('#settingsForm');
  form.innerHTML = html;
  form.dataset.initial = JSON.stringify(collect());
}

function collect() {
  const out = {};
  for (const el of $('#settingsForm').querySelectorAll('[data-key]')) {
    if (el.disabled) continue;
    const key = el.dataset.key, type = el.dataset.type;
    if (type === 'boolean') out[key] = el.checked;
    else if (type === 'multi') out[key] = [...el.querySelectorAll('input:checked')].map(i => i.value);
    else if (type === 'list') out[key] = el.value.split(',').map(v => v.trim()).filter(Boolean);
    else if ((type === 'number' || type === 'integer') && el.value !== '') out[key] = Number(el.value);
    else out[key] = el.value;
  }
  return out;
}

$('#settingsForm').addEventListener('submit', async ev => {
  ev.preventDefault();
  const initial = JSON.parse($('#settingsForm').dataset.initial || '{}');
  const now = collect(), changed = {};
  for (const k of Object.keys(now)) if (JSON.stringify(now[k]) !== JSON.stringify(initial[k])) changed[k] = now[k];
  if (!Object.keys(changed).length) return;
  $('#settingsErr').textContent = '';
  try {
    renderSettings(await api('/api/cameras/' + encodeURIComponent(current) + '/settings', { method: 'PUT', body: JSON.stringify(changed) }));
    refresh();
  } catch (e) { $('#settingsErr').textContent = e.message; }
});

$('#settingsForm').addEventListener('click', async ev => {
  const key = ev.target.dataset && ev.target.dataset.button; if (!key) return;
  if (!confirm(ev.target.textContent + '?')) return;
  try { await api('/api/cameras/' + encodeURIComponent(current) + '/settings', { method: 'PUT', body: JSON.stringify({ [key]: true }) }); }
  catch (e) { $('#settingsErr').textContent = e.message; }
});

$('#settingsClose').onclick = () => $('#settingsDlg').close();
$('#addBtn').onclick = () => { $('#addErr').textContent = ''; $('#addDlg').showModal(); };
$('#addClose').onclick = () => $('#addDlg').close();
$('#addForm').addEventListener('submit', async ev => {
  ev.preventDefault();
  const data = Object.fromEntries(new FormData(ev.target));
  $('#addErr').textContent = 'Contacting camera…';
  try {
    await api('/api/cameras', { method: 'POST', body: JSON.stringify(data) });
    ev.target.reset(); $('#addDlg').close(); refresh();
  } catch (e) { $('#addErr').textContent = e.message; }
});

function log(line) {
  const el = $('#log');
  if (el.querySelector('.muted')) el.innerHTML = '';
  const div = document.createElement('div');
  div.textContent = new Date().toLocaleTimeString() + '  ' + line;
  el.prepend(div);
  while (el.children.length > 200) el.lastChild.remove();
}

function connectEvents() {
  const es = new EventSource(withToken('/api/events'));
  const fmt = (ev, f) => es.addEventListener(ev, m => { const d = JSON.parse(m.data); log(d.name + ': ' + f(d.data)); if (ev !== 'detection') refresh(); });
  fmt('online', v => v ? 'online' : 'offline');
  fmt('motion', v => v ? 'motion' : 'motion cleared');
  fmt('streams', () => 'streams changed');
  fmt('detection', d => (d.detections || []).map(x => x.className + ' ' + Math.round(x.score * 100) + '%').join(', '));
  es.onerror = () => { es.close(); setTimeout(connectEvents, 5000); };
}

refresh().then(connectEvents);
setInterval(refresh, 15000);
</script>
</body>
</html>
`;
