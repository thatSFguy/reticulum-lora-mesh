// Alerts, graphs, the app's settings, newer versions, and setting up a node over USB.
// Loaded after the script in index.html, whose names ($, esc, invoke, gw, label, …) it uses.
'use strict';

const say = (el, text, cls) => { el.textContent = text; el.className = cls || ''; };

// ---- alerts ----
let alerts = [];
const seenAlert = () => +(localStorage.getItem('alertseen') || 0);
function renderAlertButton() {
  const open = alerts.filter((a) => a.over_ts == null).length, fresh = alerts.some((a) => a.ts > seenAlert());
  const b = $('#alertbtn');
  b.textContent = open ? `Alerts (${open})` : 'Alerts';
  b.classList.toggle('warn', open > 0); b.classList.toggle('fresh', fresh);
  b.title = open ? `${open} still going on` : 'Nothing wrong now';
}
function renderAlerts() {
  const row = (a) => `<li class="${a.over_ts == null ? 'open' : ''}"><div>${a.over_ts == null ? '<span class="tag warn" style="margin:0">now</span> ' : ''}${esc(a.text)}</div>
    <div class="sub">${esc(new Date(a.ts * 1000).toLocaleString())}${a.over_ts != null ? ` · over ${esc(new Date(a.over_ts * 1000).toLocaleString())}` : ''}</div></li>`;
  $('#alertlist').innerHTML = alerts.length ? `<ul class="alerts">${alerts.map(row).join('')}</ul>`
    : '<p class="muted">None so far. You are told when a node goes silent, a battery runs low, the noise at a node jumps, or the gateway stays away. Settings has the limits.</p>';
  renderAlerts2();
}
function renderAlerts2() { $('#alertclear').hidden = $('#alertnote').hidden = !alerts.length; }
function setAlerts(list) {
  alerts = list;
  if ($('#alertdlg').open) { markSeen(); renderAlerts(); }
  renderAlertButton();
}
function markSeen() { if (alerts.length) localStorage.setItem('alertseen', Math.max(...alerts.map((a) => a.ts))); }
$('#alertbtn').onclick = () => { markSeen(); renderAlertButton(); renderAlerts(); $('#alertdlg').showModal(); };
$('#alertclose').onclick = () => $('#alertdlg').close();
$('#alertclear').onclick = async () => {
  try { alerts = await invoke('alerts_clear'); } catch (e) { $('#alertnote').hidden = false; say($('#alertnote'), String(e), 'note err'); return; }
  renderAlerts(); renderAlertButton();
};

// ---- settings of the app ----
let conf = null;
// Light or dark: on <html> for the style sheet, in localStorage for the next start (before the settings are read)
function applyTheme(t) {
  if (t === 'light' || t === 'dark') { document.documentElement.dataset.theme = t; localStorage.setItem('theme', t); }
  else { delete document.documentElement.dataset.theme; localStorage.removeItem('theme'); }
  if (typeof drawMap === 'function' && typeof netMode !== 'undefined' && netMode === 'map') drawMap();
  drawGraphs();
}
const CONF_BOX = { reconnect: '#c-reconnect', background: '#c-background', notify: '#c-notify', alert_silent: '#c-silent', alert_batt: '#c-batt', alert_noise: '#c-noise', update_check: '#c-update' };
const CONF_NUM = { ask_min: '#c-ask-min', ping_min: '#c-ping-min', silent_min: '#c-silent-min', batt_pct: '#c-batt-pct', noise_db: '#c-noise-db' };
$('#setbtn').onclick = async () => {
  say($('#confmsg'), ''); $('#exportmsg').textContent = '';
  conf = await invoke('settings_get');
  for (const [k, s] of Object.entries(CONF_BOX)) $(s).checked = conf[k];
  for (const [k, s] of Object.entries(CONF_NUM)) $(s).value = conf[k];
  $('#c-theme').value = conf.theme;
  $('#confdlg').showModal();
};
// A node counts as silent only after several questions went unanswered, so "silent for" is at
// least three times the asking interval (settings.rs checks the same). Raised here, and said,
// as soon as the interval is typed, instead of refusing the form at Save.
$('#c-ask-min').oninput = () => {
  const ask = Math.round(+$('#c-ask-min').value) || 0, least = Math.max(20, ask * 3), s = $('#c-silent-min');
  if (ask < 5 || least > 1440 || +s.value >= least) return;
  s.value = least;
  say($('#confmsg'), `"Silent for" is now ${least} minutes: three times how often a node is asked, so that one missed answer is not an alert.`);
};
$('#confno').onclick = () => $('#confdlg').close();
$('#confsave').onclick = async () => {
  const v = { ...conf };
  for (const [k, s] of Object.entries(CONF_BOX)) v[k] = $(s).checked;
  for (const [k, s] of Object.entries(CONF_NUM)) v[k] = Math.max(0, Math.round(+$(s).value) || 0);
  v.theme = $('#c-theme').value;
  try { await invoke('settings_set', { value: v }); conf = v; applyTheme(v.theme); $('#confdlg').close(); if (typeof renderBar === 'function') renderBar(); }
  catch (e) { say($('#confmsg'), String(e), 'err'); }
};
$('#export').onclick = async () => {
  const m = $('#exportmsg'); say(m, 'Writing…');
  try { say(m, `Saved as ${await invoke('history_export')}`); } catch (e) { say(m, String(e), 'err'); }
};

// ---- a newer version ----
let update = null;
function renderUpdate() {
  $('#updbar').hidden = !update || localStorage.getItem('updskip') === update.version;
  if (update) $('#updtext').textContent = `RLM ${update.version} is out.`;
}
async function lookForUpdate() {
  update = await invoke('update_check');
  localStorage.setItem('updasked', nowS());
  renderUpdate();
  return update;
}
$('#updget').onclick = () => invoke('open_page', { url: update.url });
$('#updno').onclick = () => { localStorage.setItem('updskip', update.version); renderUpdate(); };
$('#updask').onclick = async () => {
  const m = $('#updmsg'); say(m, 'Asking GitHub…');
  try { localStorage.removeItem('updskip'); say(m, await lookForUpdate() ? `Version ${update.version} is out: see the top of the window.` : 'You have the newest version.'); }
  catch (e) { say(m, String(e), 'err'); }
};

// ---- graphs of a node ----
let graphDays = 7, graphFor = null, graphData = null, graphAt = 0;
const NS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs, parent, text) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (text != null) e.textContent = text;
  if (parent) parent.append(e);
  return e;
}
/// Clean steps for the values, at least `span` apart in all: a flat line should look flat
function scale(vals, span) {
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (hi - lo < span) { const m = (hi + lo) / 2; lo = m - span / 2; hi = m + span / 2; }
  const raw = (hi - lo) / 3, p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map((k) => k * p).find((k) => k >= raw * 0.99);
  const from = Math.floor(lo / step + 1e-9) * step, ticks = [];
  for (let i = 0; from + i * step < hi + step * 0.999; i++) ticks.push(+(from + i * step).toFixed(6));
  return { lo: ticks[0], hi: ticks[ticks.length - 1], ticks };
}
function timeTicks(from, to, days) {
  const out = [], d = new Date(from * 1000);
  if (days <= 1) { d.setMinutes(0, 0, 0); d.setHours(Math.ceil((d.getHours() + 1) / 6) * 6); for (; d / 1000 < to; d.setHours(d.getHours() + 6)) out.push([d / 1000, d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })]); }
  else { d.setHours(24, 0, 0, 0); const every = days <= 7 ? 1 : 5; for (; d / 1000 < to; d.setDate(d.getDate() + every)) out.push([d / 1000, days <= 7 ? d.toLocaleDateString([], { weekday: 'short' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' })]); }
  return out;
}
function graph(box, pts, g, o) {
  box.replaceChildren();
  const head = document.createElement('div'); head.className = 'ghead';
  const b = document.createElement('b'); b.textContent = o.title; head.append(b);
  const sub = document.createElement('span'); sub.className = 'muted'; head.append(sub); box.append(head);
  if (!pts.length) { sub.textContent = o.none; return; }
  const vs = pts.map((p) => p.v), W = Math.max(260, box.clientWidth), H = 132, L = 40, R = 64, TOP = 8, B = 20;
  sub.textContent = `lowest ${o.fmt(Math.min(...vs))}, highest ${o.fmt(Math.max(...vs))}`;
  const y = scale(vs, o.span), X = (t) => L + (t - g.from) / (g.to - g.from) * (W - L - R), Y = (v) => TOP + (y.hi - v) / (y.hi - y.lo) * (H - TOP - B);
  const s = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', tabindex: 0, 'aria-label': `${o.title}: ${sub.textContent}` });
  for (const t of y.ticks) { svg('line', { class: 'grid', x1: L, x2: W - R, y1: Y(t), y2: Y(t) }, s); svg('text', { x: L - 6, y: Y(t) + 4, 'text-anchor': 'end' }, s, o.tick(t)); }
  let edge = -99;
  for (const [t, text] of timeTicks(g.from, g.to, graphDays)) { const x = X(t); if (x < L + 14 || x > W - R - 8 || x - edge < 44) continue; edge = x; svg('text', { x, y: H - 5, 'text-anchor': 'middle' }, s, text); }
  // no line across a time without readings
  const gap = Math.max(3 * g.step, 1800), runs = [];
  pts.forEach((p, i) => { if (!i || p.ts - pts[i - 1].ts > gap) runs.push([]); runs[runs.length - 1].push(p); });
  for (const r of runs) {
    if (r.length === 1) svg('circle', { class: 'dot', cx: X(r[0].ts), cy: Y(r[0].v), r: 2.5 }, s);
    else svg('path', { class: 'line', d: r.map((p, i) => `${i ? 'L' : 'M'}${X(p.ts).toFixed(1)} ${Y(p.v).toFixed(1)}`).join('') }, s);
  }
  const last = pts[pts.length - 1];
  svg('circle', { class: 'end', cx: X(last.ts), cy: Y(last.v), r: 4 }, s);
  svg('text', { class: 'val', x: Math.min(X(last.ts) + 8, W - R + 8), y: Y(last.v) + 4 }, s, o.fmt(last.v));
  const hair = svg('line', { class: 'hair', y1: TOP, y2: H - B, visibility: 'hidden' }, s), dot = svg('circle', { class: 'end', r: 4, visibility: 'hidden' }, s);
  const tip = document.createElement('div'); tip.className = 'gtip'; tip.hidden = true;
  let at = pts.length - 1;
  const point = (i) => { at = Math.max(0, Math.min(pts.length - 1, i)); const p = pts[at], x = X(p.ts);
    for (const e of [hair, dot]) e.setAttribute('visibility', 'visible');
    hair.setAttribute('x1', x); hair.setAttribute('x2', x); dot.setAttribute('cx', x); dot.setAttribute('cy', Y(p.v));
    const v = document.createElement('b'); v.textContent = o.fmt(p.v);
    tip.replaceChildren(v, ` ${new Date(p.ts * 1000).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`);
    tip.hidden = false; tip.style.left = `${Math.max(0, Math.min(W - tip.offsetWidth, x - tip.offsetWidth / 2))}px`; };
  const away = () => { tip.hidden = true; for (const e of [hair, dot]) e.setAttribute('visibility', 'hidden'); };
  s.addEventListener('pointermove', (e) => { const x = e.clientX - s.getBoundingClientRect().left; let n = 0; pts.forEach((p, i) => { if (Math.abs(X(p.ts) - x) < Math.abs(X(pts[n].ts) - x)) n = i; }); point(n); });
  s.addEventListener('pointerleave', away); s.addEventListener('blur', away);
  s.addEventListener('focus', () => { if (s.matches(':focus-visible')) point(at); });
  s.addEventListener('keydown', (e) => { const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key]; if (d) { e.preventDefault(); point(at + d); } });
  const hold = document.createElement('div'); hold.className = 'gplot'; hold.append(s, tip); box.append(hold);
}
const GRAPHS = {
  batt: { title: 'Battery', fmt: (v) => `${v.toFixed(2)} V`, tick: (v) => v.toFixed(1), span: 0.6, none: 'no readings in this time' },
  noise: { title: 'Noise', fmt: (v) => `${Math.round(v)} dBm`, tick: (v) => String(Math.round(v)), span: 20, none: 'no readings in this time (kept since app 0.2.4, with node firmware 0.22.0-2 or newer)' },
};
function drawGraphs() {
  const el = $('#graphs'); if (!el || !graphData || graphFor !== el.dataset.id) return;
  graph($('#g-batt'), graphData.batt, graphData, GRAPHS.batt);
  graph($('#g-noise'), graphData.noise, graphData, GRAPHS.noise);
  const rows = new Map(); for (const k of ['batt', 'noise']) for (const p of graphData[k]) rows.set(p.ts, { ...rows.get(p.ts), [k]: p.v });
  $('#g-table').innerHTML = `<table><thead><tr><th>Time</th><th>Battery</th><th>Noise</th></tr></thead><tbody>${[...rows].sort((a, b) => b[0] - a[0]).map(([t, r]) =>
    `<tr><td class="n">${esc(new Date(t * 1000).toLocaleString())}</td><td class="n">${r.batt == null ? '—' : GRAPHS.batt.fmt(r.batt)}</td><td class="n">${r.noise == null ? '—' : GRAPHS.noise.fmt(r.noise)}</td></tr>`).join('')}</tbody></table>`;
}
async function loadGraphs() {
  const el = $('#graphs'); if (!el) return;
  const id = el.dataset.id, days = graphDays; graphAt = nowS();
  let d; try { d = await invoke('node_history', { id, days }); } catch (e) { if ($('#g-batt')) $('#g-batt').textContent = String(e); return; }
  if (!$('#graphs') || $('#graphs').dataset.id !== id || days !== graphDays) return;   // another node or time was chosen meanwhile
  graphFor = id; graphData = d; drawGraphs();
}
const graphsHtml = (v) => `<div id="graphs" data-id="${esc(v.id)}"><div class="ghd"><h2>History</h2><span class="seg" id="gdays">${[[1, 'Day'], [7, 'Week'], [30, 'Month']].map(([d, t]) =>
  `<button data-d="${d}" class="${d === graphDays ? 'on' : ''}">${t}</button>`).join('')}</span></div>
  <div id="g-batt" class="graph"></div><div id="g-noise" class="graph"></div>
  <details><summary class="note">As a table</summary><div id="g-table"></div></details></div>`;
function bindGraphs() {
  document.querySelectorAll('#gdays button').forEach((b) => b.onclick = () => { graphDays = +b.dataset.d;
    document.querySelectorAll('#gdays button').forEach((x) => x.classList.toggle('on', x === b)); loadGraphs(); });
  loadGraphs();
}
addEventListener('resize', drawGraphs);
setInterval(() => { if ($('#graphs') && nowS() - graphAt >= 60) loadGraphs(); }, 5000);

// ---- set up a node read over USB ----
function setupHtml(n) {
  const key = gw && gw.key_pub, sel = (r) => n.role === r ? ' selected' : '', own = OWN_APP.includes(n.board);
  return `<div id="setup"><h2>Set up this node</h2>
    <div class="set"><span class="lab">Name</span><span class="ins"><input type="text" id="su-name" maxlength="20" value="${esc(n.name || '')}"></span><span></span>
      ${own ? '<span class="lab">Role</span><span class="ins" id="su-norole">none to set: this board has its own messenger</span><span></span>'
      : `<span class="lab">Role</span><span class="ins"><select id="su-role"><option value="">leave as it is</option>
        <option value="companion"${sel('companion')}>Companion: a phone or computer connects to it</option><option value="repeater"${sel('repeater')}>Repeater: passes messages on, saves power</option></select></span><span></span>`}
      <span class="lab">Control by radio</span><span class="ins"><label><input type="checkbox" id="su-trust"${key ? ' checked' : ' disabled'}> trust this app's controller key</label></span><span></span>
      <span class="hint">${key ? 'Replaces a key the node trusts now. You can then change its settings from here, also from afar.' : 'Load the controller key first (top right) to use this.'}</span></div>
    <p><button id="su-go" class="primary">Save and restart the node</button> <span id="su-msg" role="status"></span></p></div>`;
}
function bindSetup(port) {
  const go = $('#su-go'); if (!go) return;
  go.onclick = async () => {
    const m = $('#su-msg'), plan = { name: $('#su-name').value.trim(), role: $('#su-role') ? $('#su-role').value : '', trust: $('#su-trust').checked };
    if (!plan.name && !plan.role && !plan.trust) { say(m, 'Nothing to set: give a name, a role or the key.', 'err'); return; }
    setBusy(true); go.disabled = true; say(m, 'Starting…');
    try {
      const d = await invoke('node_setup', { port, plan });
      if (plan.name) learnName(d.id, plan.name);
      say(m, `Done. The node is restarting.${d.pin ? ` To pair a phone by Bluetooth, use the PIN ${d.pin}.` : ''}${d.warning ? ` ${d.warning}` : ''}`, 'good');
    } catch (e) { say(m, String(e), 'err'); }
    finally { setBusy(false); go.disabled = false; }
  };
}

// ---- install firmware over USB ----
let flashPort = null, flashing = false;
function openFlash(p, board) {   // board: as the node on it reports it, if it was read
  flashPort = p;
  const boards = p.family === 'nrf52' ? FW_BOARDS : OTHER_BOARDS;
  $('#fl-title').textContent = `Install firmware on ${p.name}`;
  $('#fl-board').innerHTML = '<option value="">Choose the board…</option>' + boards.map(([k, n]) => `<option value="${k}">${esc(n)}</option>`).join('');
  $('#fl-eraserow').hidden = p.family === 'nrf52'; $('#fl-erase').checked = false; $('#fl-forcerow').hidden = true; $('#fl-force').checked = false;
  if (!board) board = (portKnown(p) || portBefore(p) || {}).board;   // as it said when it was last read
  $('#fl-bar').hidden = true; say($('#fl-msg'), ''); $('#fl-board').value = boards.some(([k]) => k === board) ? board : ''; $('#fl-go').disabled = !$('#fl-board').value; $('#fl-go').hidden = false; $('#fl-read').hidden = true; $('#fl-form').hidden = false;
  $('#fl-ver').textContent = ''; const asked = p.name;
  invoke('fw_version').then((v) => { if (flashPort && flashPort.name === asked) $('#fl-ver').textContent = `Version ${v}, from the project's page.`; }, (e) => { $('#fl-ver').textContent = String(e); });
  $('#flashdlg').showModal();
}
$('#fl-board').onchange = () => { $('#fl-go').disabled = !$('#fl-board').value; $('#fl-forcerow').hidden = true; $('#fl-force').checked = false; say($('#fl-msg'), ''); };
// Over USB nothing else checks the board: a wrong image leaves the node silent until the right
// one is installed. So the node on the port is asked what it is first (about 3 seconds, unless
// it was read in the last minute). One that does not answer is taken by what it said when it
// was last read, by its USB serial number; a blank board has nothing to say and goes ahead.
async function flashBoardSaid(p) {
  let w = portKnown(p);
  if (!w || Date.now() - w.at > 60000) {
    say($('#fl-msg'), 'Asking the node on the port which board it is…');
    try { w = notePort(p.name, (await invoke('read_node', { port: p.name })).node); } catch (e) { w = null; }
  }
  return w && w.board ? w : portBefore(p);
}
$('#fl-close').onclick = () => $('#flashdlg').close();
$('#flashdlg').addEventListener('cancel', (e) => { if (flashing) e.preventDefault(); });   // Escape while it writes
$('#fl-go').onclick = async () => {
  const want = $('#fl-board').value;
  if (!$('#fl-force').checked) {
    setBusy(true); $('#fl-go').disabled = $('#fl-close').disabled = true;
    const w = await flashBoardSaid(flashPort);
    setBusy(false); $('#fl-go').disabled = $('#fl-close').disabled = false; renderPorts(); renderFwUsb();
    if (w && w.board && w.board !== want) {
      say($('#fl-msg'), `The node on ${flashPort.name}${w.name ? `, ${w.name},` : ''} says it is a ${boardLabel(w.board)}. You chose the firmware for a ${boardLabel(want)}. With the wrong firmware a node stays silent until the right one is installed.`, 'err');
      $('#fl-forcerow').hidden = false; return;
    }
  }
  flashing = true; setBusy(true); $('#fl-form').hidden = true; $('#fl-go').disabled = $('#fl-close').disabled = true; $('#fl-bar').hidden = false; $('#fl-bar').firstElementChild.style.width = '0';
  say($('#fl-msg'), 'Starting… Leave the board plugged in.');
  try { await invoke('node_flash', { port: flashPort.name, board: $('#fl-board').value, erase: $('#fl-erase').checked });
    say($('#fl-msg'), 'The firmware is on the board and is starting. Next: give it a name and a role.', 'good'); $('#fl-bar').hidden = true; $('#fl-go').hidden = true; $('#fl-read').hidden = false; }
  catch (e) { say($('#fl-msg'), String(e), 'err'); $('#fl-form').hidden = false; $('#fl-bar').hidden = true; $('#fl-go').disabled = false; }
  finally { flashing = false; setBusy(false); $('#fl-close').disabled = false; }
};
// after flashing, the board may be on another port: the same serial number, else the same name, else the only one new
$('#fl-read').onclick = () => {
  const p = ports.find((x) => flashPort.serial && x.serial === flashPort.serial) || ports.find((x) => x.name === flashPort.name) || (ports.length === 1 && ports[0]);
  if (!p) { say($('#fl-msg'), 'The board has not come back yet. Wait a few seconds, or press its reset button once, then try again.', 'warn'); return; }
  $('#flashdlg').close(); readUsb(p.name);
};
function flashNews(f) { if (!flashing || f.phase !== 'working') return; $('#fl-bar').firstElementChild.style.width = `${f.pct}%`; say($('#fl-msg'), `${f.text}${f.pct ? `, ${f.pct}%` : '…'} Leave the board plugged in.`); }

// ---- start ----
if (invoke) addEventListener('DOMContentLoaded', async () => {
  T.event.listen('alerts', (ev) => setAlerts(ev.payload));
  T.event.listen('flash', (ev) => flashNews(ev.payload));
  T.event.listen('setup', (ev) => { const m = $('#su-msg'); if (m && busy) say(m, `${ev.payload}…`); });
  invoke('alerts_list').then(setAlerts, () => {});
  conf = await invoke('settings_get');
  applyTheme(conf.theme);
  if (typeof renderBar === 'function') renderBar();   // it says how often nodes are asked
  if (conf.update_check && nowS() - +(localStorage.getItem('updasked') || 0) > 86400) lookForUpdate().catch(() => {});   // offline: another day
});
