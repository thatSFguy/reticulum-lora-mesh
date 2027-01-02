// Tests of the desktop app's page (app/ui) in a real browser, with a fake native side.
//
//   node test_app/run.mjs [part of a test's name]     needs Node 22+ and Chrome or Chromium (or CHROME=/path)
//   PART=1/4 node test_app/run.mjs                    one of four equal parts, to run them side by side
//
// Clicks are real mouse clicks at the button's place on screen, so a hidden, covered or dead
// button fails. Every call the page makes is checked against the commands in app/src-tauri/src.
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path'; import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { commands } from './contract.mjs';
import * as F from './fake.mjs';
const { GW, NEAR, FAR, NEW, OLD } = F;

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url))), UI = path.join(ROOT, 'app', 'ui');
const CONF = JSON.parse(fs.readFileSync(path.join(ROOT, 'app/src-tauri/tauri.conf.json'), 'utf8')).app, WIN = CONF.windows[0];
// The page's security rules as the packaged app applies them: Tauri adds a nonce to script-src and
// style-src unless told not to, and with a nonce the browser ignores 'unsafe-inline'.
const NONCED = ['script', 'style'].filter(k => !(CONF.security.dangerousDisableAssetCspModification || []).includes(k + '-src'));
const CSP = NONCED.reduce((c, k) => c.replace(k + '-src', k + "-src 'nonce-test'"), CONF.security.csp);
const COMMANDS = commands();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- web server, browser ----
const types = { '.html': 'text/html', '.js': 'text/javascript' };
const server = http.createServer((q, s) => { const p = q.url.split('?')[0], f = path.join(UI, p === '/' ? 'index.html' : path.normalize(p));
  fs.readFile(f, (e, d) => { s.writeHead(e ? 404 : 200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'content-security-policy': CSP });
    s.end(e ? '' : f.endsWith('.html') ? NONCED.reduce((t, k) => t.replaceAll('<' + k, `<${k} nonce="test"`), d.toString()) : d); }); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const URL_ = `http://127.0.0.1:${server.address().port}/`;
const exe = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/snap/bin/chromium'].find(f => fs.existsSync(f));
if (!exe) { console.error('no Chrome or Chromium found: set CHROME'); process.exit(2); }
const profile = path.join(ROOT, '.pio', 'apptest-' + process.pid); fs.rmSync(profile, { recursive: true, force: true }); fs.mkdirSync(profile, { recursive: true });
const chrome = spawn(exe, ['--headless', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
let dport; for (let i = 0; i < 120 && !dport; i++) { await sleep(250); try { dport = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch {} }
if (!dport) { console.error('the browser did not start'); chrome.kill(); process.exit(2); }
const target = (await (await fetch(`http://127.0.0.1:${dport}/json`)).json()).find(t => t.type === 'page');
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
let seq = 0; const waiting = new Map(), errors = [];
const cdp = (method, params = {}) => new Promise((ok, no) => { waiting.set(++seq, { ok, no }); ws.send(JSON.stringify({ id: seq, method, params })); });
ws.onmessage = e => { const m = JSON.parse(e.data);
  if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result); }
  else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  else if (m.method === 'Page.javascriptDialogOpening') { errors.push('a browser message box: ' + m.params.message); cdp('Page.handleJavaScriptDialog', { accept: true }); } };
const ev = async x => { const r = await cdp('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`${x}: ${r.exceptionDetails.exception?.description}`); return r.result.value; };
const until = async (x, ms = 5000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(20)) if (await ev(x)) return; throw new Error(`timed out waiting for: ${x}`); };
await cdp('Runtime.enable'); await cdp('Page.enable');
const size = (width, height) => cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });

// ---- driving the page ----
let startScript;
/// A fresh page with empty storage; `start` sets the fake's snap, ports, ble, read, placed, fail.
async function fresh(start = {}, storage = {}) {
  if (startScript) await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: startScript });
  const src = `if (location.href.startsWith('http')) { localStorage.clear(); Object.assign(localStorage, ${JSON.stringify(storage)}); window.__START = ${JSON.stringify({ snap: F.mesh(), conf: F.conf(), graphs: F.graphs(), done: F.done(), ...start })}; ${F.BACKEND} }`;
  startScript = (await cdp('Page.addScriptToEvaluateOnNewDocument', { source: src })).identifier;
  await cdp('Page.navigate', { url: 'about:blank' }); await cdp('Page.navigate', { url: URL_ });
  await until(`document.readyState === 'complete' && window.fake && fake.calls.some(c => c[0] === 'placed_list') && typeof gw !== 'undefined' && !!gw`); await sleep(30);
}
const emit = snap => ev(`fake.emit(${JSON.stringify(snap)})`);
const calls = async name => (await ev('fake.calls')).filter(c => !name || c[0] === name).map(c => c[1]);
const seen = sel => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.checkVisibility(); })()`);
const text = sel => ev(`document.querySelector(${JSON.stringify(sel)})?.innerText.replace(/\\s+/g, ' ') ?? null`);
const mouse = async (x, y, button = 'left') => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : button, clickCount: 1 }); };
/// Scrolls to an element and clicks its middle, as a person would; fails if it is not there to click.
async function clickEl(expr, name) {
  const p = await ev(`(() => { const e = ${expr}; if (!e) return 'is not on the page'; if (!e.checkVisibility()) return 'is not visible'; if (e.disabled) return 'is disabled';
    e.scrollIntoView({ block: 'center' }); const r = e.getClientRects()[0], x = r.x + r.width / 2, y = r.y + r.height / 2, h = document.elementFromPoint(x, y);
    return h && (e.contains(h) || h.contains(e) && h.tagName === 'LABEL') ? [x, y] : 'is covered by ' + (h ? h.outerHTML.slice(0, 80) : 'the edge of the window'); })()`);
  if (!Array.isArray(p)) throw new Error(`${name} ${p}`);
  await mouse(...p); await sleep(40);
}
const click = sel => clickEl(`document.querySelector(${JSON.stringify(sel)})`, sel);
const press = (label, within = 'body') => clickEl(`[...document.querySelectorAll('${within} button')].find(b => b.checkVisibility() && b.textContent.trim() === ${JSON.stringify(label)})`, `the button "${label}"`);
const type = async (sel, t) => { await click(sel); await ev(`document.querySelector(${JSON.stringify(sel)}).select?.()`); await cdp('Input.insertText', { text: t }); };
const pickNode = id => click(`#leftbd tr[data-id="${id}"]`);
const enabled = sel => ev(`!document.querySelector(${JSON.stringify(sel)}).disabled`);
async function setFile(sel, name, bytes) {
  await ev(`(() => { const d = new DataTransfer(); d.items.add(new File([new Uint8Array(${JSON.stringify([...bytes])})], ${JSON.stringify(name)})); const e = document.querySelector('${sel}'); e.files = d.files; e.dispatchEvent(new Event('change')); })()`);
}

const sending = (o = {}) => F.mesh({ fw: F.fw(o) });
const staged = o => sending({ phase: 'staged', have: 1834, text: 'Complete. Ready to install.', eta_s: null, ...o });
const installing = (at, o, state) => sending({ phase: 'installing', have: 1834, text: 'The node holds the whole image.', eta_s: null, install: F.install(at, o, state) });
const withNode = (id, o, snap = F.mesh()) => { Object.assign(snap.nodes[id], o); return snap; };

/// The gateway and Ridge on firmware that knows the ping
const pingMesh = (ping = null, o = {}) => { const s = F.mesh(o); s.nodes[GW].status.fw = '0.25.0'; s.nodes[NEAR].status.fw = '0.25.0'; s.nodes[FAR].status.fw = '0.25.0'; s.nodes[NEAR].ping = ping; return s; };
const answeredPing = () => F.ping({ sent_ts: Math.floor(Date.now() / 1000) - 20, out: [F.hop({ id8: FAR.slice(0, 8), rssi: -97, snr: -4, blind: true }), F.hop({ id8: NEAR.slice(0, 8), rssi: -71, snr: 9 })], back: [F.hop({ id8: 'ABCD1234', rssi: -88, snr: 2 }), F.hop({ id8: GW.slice(0, 8), rssi: -60, snr: 11 })] });
/// Ridge and Solar can go by radio and are behind; Solar is two hops away
const queueMesh = (o = {}) => { const s = F.mesh(o); for (const id of [NEAR, FAR]) { s.nodes[id].status.board = 'rak-4631-nrf52840'; s.nodes[id].acl = 'allowed'; } s.nodes[FAR].status.batt_pct = 15; return s; };
const ALERTS = () => [F.alert({ ts: Math.floor(Date.now() / 1000) - 600, text: 'Ridge has not been heard for 30 minutes.' }), F.alert({ ts: 1000, kind: 'battery', text: 'Barn: the battery is down to 18% (3.58 V).', over_ts: 5000 })];
const choose = (sel, v) => ev(`(e => { e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('change')); })(document.querySelector(${JSON.stringify(sel)}))`);
const event = (name, payload) => ev(`fake.on[${JSON.stringify(name)}]({ payload: ${JSON.stringify(payload)} })`);

// Every situation a person can be in, for the tests that go through all of them.
const STATES = {
  'no gateway': () => fresh({ snap: F.nothing(), ports: [F.port()], ble: [F.ble(), F.ble({ address: '11:22:33:44:55:66', name: 'RLM-New', paired: false })] }).then(() => click('#scan')),
  'firmware tab, no gateway': () => fresh({ snap: F.nothing() }).then(() => click('#tab-fw')),
  'network': () => fresh(),
  'nearby nodes open': () => fresh({ ports: [F.port()] }).then(() => click('#sidebtn')),
  'gateway chosen': () => fresh().then(() => pickNode(GW)),
  'approved node': () => fresh().then(() => pickNode(NEAR)),
  'approved by id': () => fresh({ snap: withNode(FAR, { acl: 'allowed_id' }) }).then(() => pickNode(FAR)),
  'unverified node': () => fresh().then(() => pickNode(FAR)),
  'unapproved node': () => fresh().then(() => pickNode(NEW)),
  'a node removed': () => fresh({ snap: F.mesh({ removed: { ['D4'.repeat(16)]: 1 } }) }),
  'power on trial': () => fresh({ snap: withNode(NEAR, { last: F.outcome({ what: 'Transmit power', result: 'provisional', dbm: 5, confirm_until: Math.floor(Date.now() / 1000) + 50 }) }) }).then(() => pickNode(NEAR)),
  'map': () => fresh({ placed: { [NEAR]: { lat: 37.8, lon: -122.4, ts: 1 } } }).then(() => press('Map')).then(() => ev(`selected = '${NEAR}'; setKey = null; render()`)),
  'placing a node': () => fresh().then(() => press('Map')).then(() => press('Place', '#tray')),
  'firmware tab': () => fresh().then(() => click('#tab-fw')),
  'firmware tab, node chosen': () => fresh().then(() => click('#tab-fw')).then(() => pickNode(NEAR)),
  'firmware tab, coming from the map': () => fresh().then(() => press('Map')).then(() => click('#tab-fw')),
  'firmware being sent': () => fresh({ snap: sending() }).then(() => click('#tab-fw')),
  'firmware ready to install': () => fresh({ snap: staged() }).then(() => click('#tab-fw')),
  'install question': () => fresh({ snap: staged() }).then(() => click('#tab-fw')).then(() => click('#fwgo')),
  'installing': () => fresh({ snap: installing(1) }).then(() => click('#tab-fw')),
  'new firmware on trial': () => fresh({ snap: installing(4, { mood: 'good', title: 'The node runs 0.20.0', trial_until: Math.floor(Date.now() / 1000) + 400 }) }).then(() => click('#tab-fw')),
  'install went back': () => fresh({ snap: installing(3, { mood: 'warn', title: 'The node went back to its old firmware', over: true }, 'bad') }).then(() => click('#tab-fw')),
  'a ping answered': () => fresh({ snap: pingMesh(answeredPing()), pings: [F.pingRow({ ts: 1000, out: answeredPing().out, back: answeredPing().back }), F.pingRow({ ts: 900, ms: null })] }).then(() => pickNode(NEAR)).then(() => click('#pingold summary')).then(() => until(`!!document.querySelector('#pingrows table')`)),
  'a ping not answered': () => fresh({ snap: pingMesh(F.ping({ sent_ts: Math.floor(Date.now() / 1000) - 50, state: 'no answer', ms: null, silent: true })) }).then(() => pickNode(NEAR)),
  'several nodes question': () => fresh({ snap: queueMesh(), fwver: '0.25.0' }).then(() => click('#tab-fw')).then(() => press('Update several nodes…')),
  'connecting again': () => fresh({ snap: F.mesh({ running: false, retrying: 'it is not plugged in' }) }),
  'alerts dialog': () => fresh({ alerts: ALERTS() }).then(() => click('#alertbtn')),
  'settings dialog': () => fresh().then(() => click('#setbtn')),
  'a newer version': () => fresh({ update: F.update() }).then(() => until(`!document.querySelector('#updbar').hidden`)),
  'install question over USB': () => fresh({ snap: F.nothing(), ports: [F.port({ family: 'esp32' })] }).then(() => press('Install firmware…')).then(() => choose('#fl-board', 'heltec-v4-esp32s3')),
  'key dialog': () => fresh().then(() => click('#keybtn')),
  'about dialog': () => fresh().then(() => click('#aboutbtn')),
  'node read over USB': () => fresh({ snap: F.nothing(), ports: [F.port()], read: F.nodeRead({ node: F.info() }) }).then(() => press('Read')),
};

const tests = {
  // ---- in every situation ----
  async 'what is marked hidden cannot be seen'() {
    const bad = [];
    for (const [name, enter] of Object.entries(STATES)) { await enter();
      for (const id of await ev(`[...document.querySelectorAll('[hidden]')].filter(e => e.checkVisibility()).map(e => '#' + e.id)`)) bad.push(`${name}: ${id}`); }
    assert.deepEqual(bad, []);
  },
  async 'nothing is cut off at the smallest window'() {
    const bad = []; await size(WIN.minWidth || 900, WIN.minHeight || 600);
    try { for (const [name, enter] of Object.entries(STATES)) { try { await enter(); } catch (e) { bad.push(`${name}: ${e.message}`); continue; }
      for (const x of await ev(`[...document.querySelectorAll('button, input, select')].filter(e => e.checkVisibility() && (d => !d || d.contains(e))(document.querySelector('dialog[open]'))).filter(e => { e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return r.right > innerWidth + 1 || r.left < -1 || r.bottom > innerHeight + 1 || r.top < -1; }).map(e => e.id || e.textContent.trim())`)) bad.push(`${name}: ${x}`); } }
    finally { await size(WIN.width, WIN.height); }
    assert.deepEqual(bad, []);
  },
  async 'no undefined, null or NaN is shown'() {
    const bad = [];
    for (const [name, enter] of Object.entries(STATES)) { await enter(); const m = /.{0,30}\b(undefined|null|NaN|\[object)\b.{0,20}/.exec(await text('body')); if (m) bad.push(`${name}: ${m[0]}`); }
    // a node only known from its beacon: every optional field is missing
    const snap = F.mesh(); snap.nodes[NEAR] = F.node({ id: NEAR }); snap.nodes[FAR] = F.node({ id: FAR, hops: null, status: F.status({ id: FAR, fw: null, up_min: null, sf: null, power_dbm: null, batt_mv: null, batt_pct: null, role: null, ble: null }) });
    await fresh({ snap }); for (const id of [NEAR, FAR]) { await pickNode(id); assert.doesNotMatch(await text('body'), /undefined|null|NaN/); }
    await click('#tab-fw'); await pickNode(NEAR); assert.doesNotMatch(await text('body'), /undefined|null|NaN/);
    assert.deepEqual(bad, []);
  },

  // ---- tabs and views ----
  async 'List and Map belong to the Network tab only'() {
    await fresh(); assert.ok(await seen('#netmode')); await press('Map'); assert.ok(await seen('#map')); assert.ok(!await seen('#leftbd'));
    await click('#tab-fw'); assert.ok(!await seen('#netmode'), 'List/Map show on Firmware update'); assert.ok(!await seen('#map')); assert.ok(await seen('#leftbd'));
    await click('#tab-net'); assert.ok(await seen('#netmode')); assert.ok(await seen('#map'), 'back on the map');
    await press('List'); assert.ok(await seen('#leftbd table')); assert.ok(!await seen('#map'));
  },
  async 'without a gateway the app says what to do, and shows what it last knew'() {
    await fresh({ snap: { ...F.mesh(), running: false, gateway: null } }); assert.match(await text('#gwbar'), /No gateway.*showing what this computer heard last/); assert.match(await text('#leftbd'), /Ridge/);
    assert.ok(!await seen('#gwstop')); await click('#tab-fw'); assert.match(await text('#leftbd'), /Connect a gateway first/);
  },

  // ---- near this computer ----
  async 'a USB node can be read, or used as the gateway'() {
    await fresh({ snap: F.nothing(), ports: [F.port()], read: F.nodeRead({ node: F.info() }) });
    await press('Read'); assert.match(await text('#readdlg'), /Attic.*Low-battery cut-off 3300 mV, resume 3600 mV.*Neighbours it hears/i); await click('#readclose'); assert.ok(!await seen('#readdlg'));
    await press('Use as gateway'); assert.deepEqual(await calls('gateway_start_usb'), [{ port: 'COM7' }]);
  },
  async 'a node that does not answer over USB gives the reason'() {
    await fresh({ snap: F.nothing(), ports: [F.port()], fail: { read_node: 'COM7 is in use by another program' } });
    await press('Read'); assert.match(await text('#readdlg'), /COM7 is in use/); await click('#readclose'); assert.ok(await enabled('#scan'), 'the buttons work again');
  },
  async 'a new Bluetooth node needs its PIN'() {
    await fresh({ snap: F.nothing(), ble: [F.ble({ paired: false })], read: F.nodeRead({ node: F.info() }) });
    await click('#scan'); await press('Pair and read'); assert.deepEqual(await calls('ble_read_node'), []);
    await type('input[data-pin]', '123456'); await press('Pair and read'); assert.equal((await calls('ble_read_node'))[0].pin, '123456');
  },
  async 'a node just plugged in is read, unless a gateway runs'() {
    await fresh({ snap: F.nothing(), read: F.nodeRead({ node: F.info() }) }); await ev(`fake.plug([${JSON.stringify(F.port())}])`); await until(`fake.calls.some(c => c[0] === 'read_node')`);
    await fresh(); await ev(`fake.plug([${JSON.stringify(F.port())}])`); await sleep(60); assert.deepEqual(await calls('read_node'), []);
  },

  // ---- settings ----
  async 'relay, transmit limit and receive gain: shown and sent on firmware that has them'() {
    const m = F.mesh(); m.nodes[NEAR].status.settings = F.settings({ lowbatt: [3400, 3750], beacon_s: 30, sleep: true, relay: false, duty: 25, rxboost: true });
    await fresh({ snap: m }); await pickNode(NEAR);
    assert.deepEqual(await ev(`['s-relay', 's-duty', 's-rxboost'].map(i => document.getElementById(i).value)`), ['0', '25', 'on']);
    assert.match(await text('#settings'), /Now: off\. Turn it off on a node that moves/); assert.match(await text('#settings'), /Now: 25 % of the time/);
    await ev(`document.getElementById('s-relay').value = '1'`); await click('[data-send=relay]');
    await type('#s-duty', '10'); await click('[data-send=duty]');
    await ev(`document.getElementById('s-rxboost').value = 'default'`); await click('[data-send=rxboost]');
    await type('#s-duty', '0'); await click('[data-send=duty]'); assert.match(await text('#setmsg'), /1 to 100/);
    assert.deepEqual((await calls('node_command')).map(c => [c.what, c.value]), [['relay', true], ['duty', 10], ['rxboost', 'default']]);
  },
  async 'relay, transmit limit and receive gain: off for a node that does not report them'() {
    await fresh(); await pickNode(NEAR);                     // firmware before 0.26.0
    assert.deepEqual(await ev(`['relay', 'duty', 'rxboost'].map(w => document.querySelector('[data-send=' + w + ']').disabled)`), [true, true, true]);
    assert.match(await text('#settings'), /firmware before v0\.26\.0/);
    assert.equal(await ev(`document.querySelector('[data-send=sleep]').disabled`), false);
    // a radio chip without the boost: the other two work
    const m = F.mesh(); m.nodes[NEAR].status.settings = F.settings({ relay: true, duty: 100, rxboost: null });
    await fresh({ snap: m }); await pickNode(NEAR);
    assert.deepEqual(await ev(`['relay', 'duty', 'rxboost'].map(w => document.querySelector('[data-send=' + w + ']').disabled)`), [false, false, true]);
    assert.match(await text('#settings'), /radio has none/); assert.match(await text('#settings'), /Now: none\./);
  },
  async 'settings show what the node reports, and are sent as typed'() {
    await fresh(); await pickNode(NEAR);
    assert.deepEqual(await ev(`['s-cut', 's-res', 's-beacon', 's-sleep'].map(i => document.getElementById(i).value)`), ['3400', '3750', '30', '1']);
    await type('#s-name', 'Hilltop'); await click('[data-send=name]'); await type('#s-power', '10'); await click('[data-send=power]');
    await type('#s-cut', '3200'); await click('[data-send=lowbatt][data-val="1"]'); await click('[data-send=lowbatt][data-val="0"]');
    await type('#s-batt', '3,65'); await click('[data-send=battcal]');
    const sent = (await calls('node_command')).map(c => [c.id, c.what, c.value]);
    assert.deepEqual(sent, [[NEAR, 'name', 'Hilltop'], [NEAR, 'power', '10'], [NEAR, 'lowbatt', { cutoff: 3200, resume: 3500 }], [NEAR, 'lowbatt', { cutoff: 0, resume: 0 }], [NEAR, 'battcal', 3650]]);
  },
  async 'a lowered power can be kept from beside the power field'() {
    const trial = (left) => withNode(NEAR, { last: F.outcome({ what: 'Transmit power', value: '5 dBm', result: 'provisional', dbm: 5, confirm_until: Math.floor(Date.now() / 1000) + left }) });
    await fresh(); await pickNode(NEAR); assert.equal(await text('#s-trial'), '');
    await emit(trial(50)); assert.match(await text('#s-trial'), /on trial.*Keep 5 dBm/); assert.match(await text('#dinfo'), /Keep 5 dBm/);
    await click('#s-trial .keepnow'); assert.deepEqual(await calls('node_command'), [{ id: NEAR, what: 'confirm', value: 5 }]);
    await emit(trial(-5)); assert.match(await text('#s-trial'), /was not kept/); assert.equal(await ev(`document.querySelectorAll('.keepnow').length`), 0);
  },
  async 'a power set here can be saved on the node'() {
    await fresh(); await pickNode(NEAR); assert.equal(await ev(`!!document.querySelector('#savepower')`), false);
    await emit(withNode(NEAR, { power_kept: 20, last: F.outcome({ what: 'Transmit power', value: '20 dBm', result: 'applied', dbm: 20 }) }));
    assert.match(await text('#s-trial'), /Save 20 dBm on the node/);
    await click('#savepower'); assert.deepEqual(await calls('node_command'), [{ id: NEAR, what: 'savepower', value: 20 }]);
    await emit(withNode(NEAR, { power_kept: null, last: F.outcome({ what: 'Save transmit power', value: '20 dBm', result: 'applied' }) }));
    assert.equal(await ev(`!!document.querySelector('#savepower')`), false); assert.match(await text('#dinfo'), /Save transmit power: 20 dBm — applied/);
  },
  async 'each direction of a link shows its own signal under its own column'() {
    const s = withNode(NEAR, { status: F.status({ id: NEAR, name: 'Ridge', nbrs: [F.nbr({ id: OLD, rssi: -47, snr: 12 })] }) });
    s.nodes[OLD].status = F.status({ id: OLD, nbrs: [F.nbr({ id: NEAR, rssi: -35, snr: 9 })] });
    await fresh({ snap: s }); await pickNode(NEAR);
    const cells = await ev(`[...document.querySelectorAll('#dinfo table tbody tr:first-child td')].map(td => td.innerText.replace(/\\s+/g, ' '))`);
    assert.equal(cells.length, 3); assert.match(cells[1], /-47 dBm · 12 dB/); assert.match(cells[2], /-35 dBm · 9 dB/); assert.doesNotMatch(await text('#dinfo'), /there:|Signal/);
  },
  async 'the list marks nodes behind the newest build'() {
    const s = F.mesh(); s.nodes[NEAR].status.fw = '0.24.4'; s.nodes[FAR].status.fw = '0.24.4-3-gabc1234'; s.nodes[OLD].status.fw = '0.24.2-11-g8d0';
    await fresh({ snap: s }); await ev(`fake.fwver = '0.24.4'; fwVerAt -= 301000`); await emit(s);
    await until(`!!document.querySelector('#leftbd tr[data-id="${OLD}"] td:nth-child(4) .tag')`);
    const cell = (id) => ev(`document.querySelector('#leftbd tr[data-id="${id}"] td:nth-child(4)').innerText.replace(/\\s+/g, ' ')`);
    assert.doesNotMatch(await cell(NEAR), /update|differs/); assert.doesNotMatch(await cell(FAR), /update|differs/, 'a newer build is not behind');
    assert.match(await cell(OLD), /0\.24\.2-11 update/);
  },
  async 'a signal reading that is minutes old shows its age'() {
    const s = withNode(NEAR, { status: F.status({ id: NEAR, name: 'Ridge', nbrs: [F.nbr({ id: OLD, rssi: -84, snr: 8, age_s: 312 }), F.nbr({ id: FAR, rssi: -40, snr: 11, age_s: 7 })] }) });
    await fresh({ snap: s }); await pickNode(NEAR);
    const rows = await ev(`[...document.querySelectorAll('#dinfo table tbody tr')].map(tr => tr.children[1].innerText.replace(/\\s+/g, ' '))`);
    assert.match(rows[0], /-84 dBm · 8 dB · 5 min ago/); assert.match(rows[1], /-40 dBm · 11 dB$/);
    assert.equal(await ev(`document.querySelectorAll('#dinfo table .old').length`), 1);
  },
  async 'a node without a cut-off starts at 3300 / 3600'() {
    await fresh({ snap: withNode(NEAR, { status: F.status({ id: NEAR, name: 'Ridge', settings: F.settings() }) }) }); await pickNode(NEAR);
    assert.deepEqual(await ev(`['s-cut', 's-res'].map(i => document.getElementById(i).value)`), ['3300', '3600']); assert.match(await text('#settings'), /Now: off/);
  },
  async 'bad values are refused before anything is sent'() {
    await fresh(); await pickNode(NEAR); await type('#s-cut', '2000'); await click('[data-send=lowbatt][data-val="1"]'); assert.match(await text('#setmsg'), /2800 to 4000/);
    await type('#s-batt', '365'); await click('[data-send=battcal]'); assert.match(await text('#setmsg'), /2\.5 to 4\.5 V/);
    await type('#s-loc', 'nowhere'); await click('[data-send=loc]'); assert.match(await text('#setmsg'), /not a map cell/); assert.deepEqual(await calls('node_command'), []);
  },
  async 'typing is not lost when news arrives'() {
    await fresh(); await pickNode(NEAR); await type('#s-name', 'Half typ'); const snap = F.mesh(); snap.nodes[NEAR].status.batt_mv = 3700; await emit(snap);
    assert.equal(await ev(`document.getElementById('s-name').value`), 'Half typ'); assert.match(await text('#dinfo'), /3.70 V/);
  },
  async 'a restart takes two clicks'() {
    await fresh(); await pickNode(NEAR); await click('[data-send=reboot]'); assert.deepEqual(await calls('node_command'), []);
    await click('[data-send=reboot]'); assert.equal((await calls('node_command'))[0].what, 'reboot');
  },
  async 'a refused command says why'() {
    await fresh({ fail: { node_command: 'Wait for the node to answer the last command' } }); await pickNode(NEAR); await click('[data-send=sleep]'); assert.match(await text('#setmsg'), /Wait for the node/);
  },
  async 'approving: by key when verified, by id when not'() {
    await fresh(); await pickNode(NEW); await press('Approve this node'); await pickNode(FAR); assert.match(await text('#settings'), /2 hops away/); await press('Approve it by its id');
    assert.deepEqual(await calls('node_approve'), [{ id: NEW, allow: true }, { id: FAR, allow: true }]);
    await emit(withNode(FAR, { acl: 'allowed_id' })); assert.match(await text('#leftbd'), /approved by id/); await press('Stop approving this node'); assert.equal((await calls('node_approve'))[2].allow, false);
  },
  async 'the list says whether a node repeats, beside its role and hops'() {
    const set = relay => F.settings({ relay, duty: 100, rxboost: true });
    await fresh({ snap: withNode(NEAR, { hops: 2, status: F.status({ id: NEAR, fw: '0.26.1', role: 'companion', settings: set(false) }) }) });
    assert.match(await text(`#leftbd tr[data-id="${NEAR}"]`), /Companion \(non-repeating\) - 2 hops/);
    await pickNode(NEAR); assert.match(await text('#dinfo'), /Role Companion \(non-repeating\)/);
    await fresh({ snap: withNode(NEAR, { hops: 1, status: F.status({ id: NEAR, fw: '0.26.1', role: 'companion', settings: set(true) }) }) });
    assert.match(await text(`#leftbd tr[data-id="${NEAR}"]`), /Companion \(repeating\) - 1 hop/);
    // firmware before 0.26.0 does not say, and always repeats
    await fresh({ snap: withNode(NEAR, { hops: 1, status: F.status({ id: NEAR, fw: '0.20.0', role: 'repeater' }) }) });
    assert.match(await text(`#leftbd tr[data-id="${NEAR}"]`), /Repeater \(repeating\) - 1 hop/);
  },
  async 'a node can be hidden and shown again, or removed in two clicks'() {
    for (const snap of [F.mesh(), { ...F.mesh({ key_pub: null }), running: false, gateway: null }]) {
      await fresh({ snap }); await pickNode(OLD); await click('#hidenode'); assert.deepEqual(await calls('node_remove'), [{ id: OLD, remove: true }]);
      assert.doesNotMatch(await text('#leftbd table'), /Barn/); assert.match(await text('#removed'), /Hidden: Barn/); assert.ok(!await seen('#rmnode'));
      await press('show again'); assert.match(await text('#leftbd table'), /Barn/); assert.ok(!await seen('#removed'));
      // removed: gone without a line below the list; the native side brings it back when it is heard
      await fresh({ snap }); await pickNode(OLD); await click('#rmnode'); assert.deepEqual(await calls('node_remove'), []); assert.match(await text('#rmnode'), /Click again/);
      await emit(snap); assert.match(await text('#rmnode'), /Click again/, 'a fresh report must not undo the first click');
      await click('#rmnode'); assert.deepEqual(await calls('node_remove'), [{ id: OLD, remove: true, forget: true }]);
      assert.doesNotMatch(await text('#leftbd table'), /Barn/); assert.ok(!await seen('#removed')); assert.ok(!await seen('#rmnode'));
    }
    await fresh(); await pickNode(GW); assert.ok(!await seen('#rmnode'), 'the gateway in use cannot be removed');
    await fresh({ fail: { node_remove: 'A firmware update to this node is running' } }); await pickNode(NEAR); await click('#rmnode'); await click('#rmnode'); assert.match(await text('#rmmsg'), /update to this node/); assert.match(await text('#leftbd table'), /Ridge/);
  },
  async 'the window opens inside the screen'() { assert.ok(WIN.preventOverflow && WIN.center); },
  // ---- reconnecting ----
  async 'a lost gateway: the app says it keeps trying, why, and can be told to stop'() {
    await fresh(); await emit(F.mesh({ running: false, retrying: 'it is not plugged in', error: 'Lost the USB connection' }));
    assert.match(await text('#gwbar'), /Connecting to the gateway again.*not plugged in/); assert.match(await text('#leftbd'), /Ridge/); assert.equal(await text('#gwstop'), 'Stop trying');
    await click('#gwstop'); assert.equal((await calls('gateway_stop')).length, 1);
    await emit(F.mesh({ running: false })); assert.match(await text('#gwbar'), /No gateway/); assert.ok(!await seen('#gwstop'));
    await emit(F.mesh()); assert.equal(await text('#gwstop'), 'Stop gateway');
  },
  async 'a board plugged in is read, but not while the app reconnects or installs'() {
    await fresh({ snap: F.nothing(), read: F.nodeRead({ node: F.info() }) }); await ev(`fake.plug(${JSON.stringify([F.port()])})`); await sleep(60); assert.equal((await calls('read_node')).length, 1);
    await fresh({ snap: F.mesh({ running: false, retrying: 'it is not plugged in' }) }); await ev(`fake.plug(${JSON.stringify([F.port()])})`); await sleep(60); assert.deepEqual(await calls('read_node'), []);
    await fresh({ snap: F.nothing(), ports: [F.port()] }); await press('Install firmware…'); await ev(`fake.plug(${JSON.stringify([F.port(), F.port({ name: 'COM8' })])})`); await sleep(60); assert.deepEqual(await calls('read_node'), []);
  },
  // ---- alerts ----
  async 'alerts: counted while they last, read once, listed with their end'() {
    await fresh(); assert.equal(await text('#alertbtn'), 'Alerts'); await click('#alertbtn'); assert.match(await text('#alertlist'), /None so far/); await click('#alertclose');
    await event('alerts', ALERTS()); assert.equal(await text('#alertbtn'), 'Alerts (1)'); assert.ok(await ev(`document.querySelector('#alertbtn').classList.contains('fresh')`));
    await click('#alertbtn'); assert.match(await text('#alertlist'), /now Ridge has not been heard for 30 minutes.*Barn.*over/); assert.ok(!await ev(`document.querySelector('#alertbtn').classList.contains('fresh')`));
    await event('alerts', ALERTS().map(a => ({ ...a, over_ts: 9 }))); assert.doesNotMatch(await text('#alertlist'), /now Ridge/); assert.equal(await text('#alertbtn'), 'Alerts');
    await fresh({ alerts: [F.alert({ ts: 5, text: '<img src=x onerror=alert(1)>' })] }); await click('#alertbtn'); assert.match(await text('#alertlist'), /<img/);
  },
  async 'alerts: the list can be cleared'() {
    await fresh(); await click('#alertbtn'); assert.ok(!await seen('#alertclear'), 'nothing to clear'); await click('#alertclose');
    await fresh({ alerts: ALERTS() }); assert.equal(await text('#alertbtn'), 'Alerts (1)'); await click('#alertbtn'); assert.match(await text('#alertnote'), /still lasts is not told a second time/);
    await click('#alertclear'); assert.deepEqual(await calls('alerts_clear'), [{}]); assert.match(await text('#alertlist'), /None so far/); assert.ok(!await seen('#alertclear')); assert.equal(await text('#alertbtn'), 'Alerts');
    await event('alerts', [ALERTS()[0]]); assert.match(await text('#alertlist'), /now Ridge/, 'the next trouble shows'); assert.ok(await seen('#alertclear'));
    await fresh({ alerts: ALERTS(), fail: { alerts_clear: 'The history could not be written' } }); await click('#alertbtn'); await click('#alertclear'); assert.match(await text('#alertnote'), /could not be written/); assert.match(await text('#alertlist'), /Ridge/);
  },
  async 'light or dark is chosen in the settings and kept for the next start'() {
    const bg = () => ev(`getComputedStyle(document.documentElement).backgroundColor`), LIGHT = 'rgb(243, 245, 247)', DARK = 'rgb(17, 22, 27)';
    await fresh(); assert.equal(await bg(), LIGHT); await click('#setbtn'); assert.equal(await ev(`document.getElementById('c-theme').value`), 'system');
    await choose('#c-theme', 'dark'); assert.equal(await bg(), LIGHT, 'not before Save'); await click('#confsave'); assert.equal(await bg(), DARK);
    assert.equal((await calls('settings_set'))[0].value.theme, 'dark'); assert.equal(await ev(`localStorage.getItem('theme')`), 'dark');
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    try {
      await fresh({ conf: F.conf({ theme: 'light' }) }, { theme: 'light' }); assert.equal(await bg(), LIGHT, 'light on a dark computer');
      await fresh(); assert.equal(await bg(), DARK, 'as the computer is set');
      await fresh({ conf: F.conf({ theme: 'system' }) }, { theme: 'dark' }); assert.equal(await bg(), DARK, 'what the settings say wins over what was kept'); assert.equal(await ev(`localStorage.getItem('theme')`), null);
    } finally { await cdp('Emulation.setEmulatedMedia', { features: [] }); }
    await fresh({ conf: F.conf({ theme: 'dark' }) }, { theme: 'dark' }); assert.equal(await bg(), DARK); await pickNode(NEAR);
    assert.equal(await ev(`getComputedStyle(document.querySelector('#rightbd')).color`), 'rgb(228, 233, 238)');
  },
  async 'marked text stays marked when news arrives'() {
    const mark = sel => ev(`(e => { const r = document.createRange(); r.selectNodeContents(e); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return String(s); })(document.querySelector(${JSON.stringify(sel)}))`);
    const marked = () => ev(`String(getSelection())`);
    await fresh(); await pickNode(NEAR); const id = await mark('#dinfo .id'); assert.equal(id, NEAR);
    await emit(withNode(NEAR, { status_ts: 5 })); await ev(`gw.now += 60; renderNetTable(); renderDetail()`); assert.equal(await marked(), NEAR, 'in the details');
    await ev(`getSelection().removeAllRanges()`); await emit(withNode(NEAR, { missed_in_row: 3 })); assert.match(await text('#dinfo'), /no answer ×3/, 'drawn again once nothing is marked');
    const cell = await mark(`#leftbd tr[data-id="${OLD}"] td.n[title]`); assert.match(cell, /0\.18\.0/);
    await emit(withNode(OLD, { missed_in_row: 9 })); assert.equal(await marked(), cell, 'in the list');
    await ev(`getSelection().removeAllRanges()`); await emit(withNode(OLD, { missed_in_row: 9 })); assert.match(await text('#leftbd'), /no answer ×9/);
    await click('#tab-fw'); await pickNode(NEAR); const fwid = await mark('#fwform .id'); await emit(sending()); assert.equal(await marked(), fwid, 'on the firmware tab'); assert.match(await text('#fwprog'), /612 of 1834/, 'the progress still moves');
  },
  async 'the newest build is asked for again, not kept from the start'() {
    await fresh(); await click('#tab-fw'); await pickNode(NEAR); await until(`document.querySelector('#fwver').textContent === 'newest build: 0.20.0'`);
    await ev(`fake.fwver = '0.24.1'`); await emit(F.mesh()); await sleep(60); assert.equal(await text('#fwver'), 'newest build: 0.20.0', 'not with every report');
    await click('#tab-net'); await click('#tab-fw'); await until(`document.querySelector('#fwver')?.textContent === 'newest build: 0.24.1'`);
    await ev(`fake.fwver = '0.24.2'; fwVerAt -= 301000`); await emit(F.mesh()); await until(`document.querySelector('#fwver').textContent === 'newest build: 0.24.2'`);
    await ev(`fake.fail.fw_version = 'offline'; fwVerAt -= 301000`); await emit(F.mesh()); await sleep(60); assert.equal(await text('#fwver'), 'newest build: 0.24.2', 'the last known stays when the page cannot be reached');
  },
  async 'a board with its own messenger is a companion with no role to set'() {
    const deck = F.info({ board: 'lilygo-tdeck-esp32s3', role: 'repeater', name: 'Deck' });   // firmware before 0.24.1 calls it a repeater
    await fresh({ snap: { ...F.nothing(), key_pub: F.mesh().key_pub }, ports: [F.port({ family: 'esp32' })], read: F.nodeRead({ node: deck }), done: F.done() }); await press('Read');
    assert.match(await text('#readbd'), /Role Companion: it has its own messenger/); assert.ok(!await seen('#su-role')); assert.match(await text('#setup'), /none to set: this board has its own messenger/);
    await type('#su-name', 'Pocket'); await click('#su-go'); assert.deepEqual(await calls('node_setup'), [{ port: 'COM7', plan: { name: 'Pocket', role: '', trust: true } }]);
    await fresh({ snap: withNode(NEAR, { status: F.status({ id: NEAR, name: 'Deck', board: 'lilygo-tdeck-esp32s3', role: 'repeater' }) }) });
    assert.match(await text(`#leftbd tr[data-id="${NEAR}"]`), /Companion/); await pickNode(NEAR); assert.match(await text('#dinfo'), /Role Companion \(repeating\) · its own messenger/);
    assert.match(await text(`#leftbd tr[data-id="${OLD}"]`), /Repeater/, 'other boards as they report');
  },
  // ---- the app's settings ----
  async 'how often nodes are asked is a setting, and the gateway line says it'() {
    await fresh({ conf: F.conf({ ask_min: 60, silent_min: 180 }) }); assert.match(await text('#gwbar'), /each about every 60 minutes/);
    await click('#setbtn'); assert.equal(await ev(`document.getElementById('c-ask-min').value`), '60'); assert.match(await text('#confdlg'), /Hidden and removed nodes are never asked/);
    // "silent for" follows by itself, and says so; it is never lowered
    await type('#c-ask-min', '240'); assert.equal(await ev(`document.getElementById('c-silent-min').value`), '720'); assert.match(await text('#confmsg'), /"Silent for" is now 720 minutes/);
    await type('#c-ask-min', '100'); assert.equal(await ev(`document.getElementById('c-silent-min').value`), '720');
    await type('#c-ask-min', '240'); await click('#confsave');
    assert.deepEqual(await calls('settings_set'), [{ value: F.conf({ ask_min: 240, silent_min: 720 }) }]); assert.match(await text('#gwbar'), /each about every 4 hours/);
  },
  async 'settings of the app are shown, changed and refused with the reason'() {
    await fresh({ conf: F.conf({ silent_min: 45, notify: false }) }); await click('#setbtn');
    assert.deepEqual(await ev(`['c-silent-min', 'c-batt-pct', 'c-noise-db'].map(i => document.getElementById(i).value)`), ['45', '20', '10']);
    assert.deepEqual(await ev(`['c-reconnect', 'c-background', 'c-notify', 'c-silent'].map(i => document.getElementById(i).checked)`), [true, false, false, true]);
    await click('#c-background'); await type('#c-batt-pct', '35'); await click('#confsave');
    assert.deepEqual(await calls('settings_set'), [{ value: F.conf({ silent_min: 45, notify: false, background: true, batt_pct: 35 }) }]); assert.ok(!await seen('#confdlg'));
    await click('#setbtn'); assert.equal(await ev(`document.getElementById('c-batt-pct').value`), '35'); await type('#c-batt-pct', '50'); await click('#confno'); assert.equal((await calls('settings_set')).length, 1);
    await fresh({ fail: { settings_set: 'Battery below: 5 to 80%' } }); await click('#setbtn'); await click('#confsave'); assert.match(await text('#confmsg'), /5 to 80%/); assert.ok(await seen('#confdlg'));
  },
  async 'the history can be saved as a table'() {
    await fresh(); await click('#setbtn'); await click('#export'); assert.match(await text('#exportmsg'), /Saved as C:.Users.me.Downloads.RLM-history-1.csv/);
    await fresh({ fail: { history_export: 'Could not write it' } }); await click('#setbtn'); await click('#export'); assert.match(await text('#exportmsg'), /Could not write/);
  },
  // ---- newer versions ----
  async 'a newer version is said once a day, can be opened or skipped'() {
    await fresh({ update: F.update() }); await until(`!document.querySelector('#updbar').hidden`); assert.match(await text('#updbar'), /RLM 9.9.9 is out/);
    await click('#updget'); assert.deepEqual(await calls('open_page'), [{ url: F.update().url }]); await click('#updno'); assert.ok(!await seen('#updbar'));
    const today = String(Math.floor(Date.now() / 1000) - 3600);
    await fresh({ update: F.update() }, { updasked: today }); await sleep(60); assert.deepEqual(await calls('update_check'), []); assert.ok(!await seen('#updbar'));
    await click('#aboutbtn'); await click('#updask'); assert.match(await text('#updmsg'), /9.9.9 is out/);
    await fresh({ update: F.update() }, { updskip: '9.9.9' }); await sleep(60); assert.ok(!await seen('#updbar'), 'skipped');
    await fresh({ conf: F.conf({ update_check: false }) }); await sleep(60); assert.deepEqual(await calls('update_check'), []);
    await click('#aboutbtn'); await click('#updask'); assert.match(await text('#updmsg'), /newest version/);
  },
  // ---- graphs ----
  async 'a node shows its battery and noise over time'() {
    await fresh(); await pickNode(NEAR); await until(`document.querySelectorAll('#graphs svg').length === 2`);
    assert.deepEqual(await calls('node_history'), [{ id: NEAR, days: 7 }]);
    assert.match(await text('#g-batt'), /Battery lowest 3\.\d\d V, highest 4\.\d\d V/); assert.match(await text('#g-noise'), /Noise lowest -1\d\d dBm, highest -84 dBm/);
    assert.equal(await ev(`document.querySelectorAll('#g-batt path.line').length`), 2, 'no line across the day without readings');
    // everything drawn is inside the picture
    assert.deepEqual(await ev(`[...document.querySelectorAll('#graphs svg')].flatMap(s => { const b = s.getBoundingClientRect(); return [...s.querySelectorAll('text, path, circle:not([visibility])')].filter(e => { const r = e.getBoundingClientRect(); return r.left < b.left - 1 || r.right > b.right + 1 || r.top < b.top - 1 || r.bottom > b.bottom + 1; }).map(e => e.textContent || e.tagName); })`), []);
    await click('#gdays [data-d="1"]'); assert.deepEqual((await calls('node_history'))[1], { id: NEAR, days: 1 });
  },
  async 'pointing at a graph, or the arrow keys, give the value and time'() {
    await fresh(); await pickNode(NEAR); await until(`document.querySelectorAll('#graphs svg').length === 2`);
    const p = await ev(`(() => { const e = document.querySelector('#g-batt svg'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 3, r.y + 50]; })()`);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p[0], y: p[1] }); assert.match(await text('#g-batt .gtip'), /^\d\.\d\d V .*\d\d/);
    const before = await text('#g-batt .gtip'); await ev(`(() => { const e = document.querySelector('#g-batt svg'); for (let i = 0; i < 5; i++) e.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' })); })()`); assert.notEqual(await text('#g-batt .gtip'), before);
    await ev(`document.querySelector('#graphs details').open = true`); assert.ok(await ev(`document.querySelectorAll('#g-table tbody tr').length`) > 150);
  },
  async 'graphs with nothing or one reading, and of the node chosen last'() {
    const none = { ...F.graphs(), batt: [], noise: [] }; await fresh({ graphs: none }); await pickNode(NEAR); await until(`/no readings/.test(document.querySelector('#g-batt').textContent)`); assert.match(await text('#g-noise'), /node firmware 0.22.0-2/);
    await fresh({ graphs: { ...none, batt: F.graphs().batt.slice(-1) } }); await pickNode(NEAR); await until(`!!document.querySelector('#g-batt svg')`); assert.doesNotMatch(await ev(`document.querySelector('#graphs').innerHTML`), /NaN|undefined|Infinity/);
    await fresh(); await pickNode(NEAR); await pickNode(FAR); await sleep(60); assert.equal(await ev(`document.querySelector('#graphs').dataset.id`), FAR); assert.equal((await calls('node_history')).at(-1).id, FAR);
    // a fresh report of the mesh leaves the graphs alone
    await ev(`document.querySelector('#g-batt').dataset.mark = '1'`); await emit(F.mesh()); assert.equal(await ev(`document.querySelector('#g-batt').dataset.mark`), '1');
  },
  // ---- a new node over USB ----
  async 'a node read over USB can be set up: name, role, key'() {
    const start = { ports: [F.port()], read: F.nodeRead({ node: F.info() }), done: F.done({ pin: '123456' }) };
    await fresh({ snap: { ...F.nothing(), key_pub: F.mesh().key_pub }, ...start }); await press('Read'); assert.equal(await ev(`document.getElementById('su-role').value`), 'repeater');
    await type('#su-name', 'Porch'); await choose('#su-role', 'companion'); await click('#su-go');
    assert.deepEqual(await calls('node_setup'), [{ port: 'COM7', plan: { name: 'Porch', role: 'companion', trust: true } }]); assert.match(await text('#su-msg'), /Done.*PIN 123456/);
    await fresh({ snap: F.nothing(), ...start }); await press('Read'); assert.ok(!await enabled('#su-trust')); assert.match(await text('#setup'), /Load the controller key first/);
    await type('#su-name', ' '); await choose('#su-role', ''); await click('#su-go'); assert.match(await text('#su-msg'), /Nothing to set/); assert.deepEqual(await calls('node_setup'), []);
    await fresh({ snap: F.nothing(), ...start, fail: { node_setup: 'The node did not confirm the name.' } }); await press('Read'); await click('#su-go'); assert.match(await text('#su-msg'), /did not confirm/); assert.ok(await enabled('#su-go'));
    await fresh({ snap: F.nothing(), ble: [F.ble()], read: F.nodeRead({ node: F.info() }) }); await click('#scan'); await press('Read'); assert.ok(!await seen('#setup'), 'set-up is over USB only');
  },
  async 'firmware goes on a board over USB, then it can be set up'() {
    await fresh({ snap: F.nothing(), ports: [F.port({ serial: 'S1' })], read: F.nodeRead({ node: F.info({ board: 'rak-4631-nrf52840' }) }) }); await press('Install firmware…');
    assert.match(await text('#fl-ver'), /0\.20\.0/); assert.ok(!await enabled('#fl-go')); assert.ok(!await seen('#fl-erase')); assert.match(await text('#fl-board'), /RAK WisBlock 4631/); assert.doesNotMatch(await text('#fl-board'), /T-Deck/);
    await choose('#fl-board', 'rak-4631-nrf52840'); await click('#fl-go'); assert.deepEqual(await calls('node_flash'), [{ port: 'COM7', board: 'rak-4631-nrf52840', erase: false }]);
    assert.match(await text('#fl-msg'), /on the board/); assert.ok(!await seen('#fl-go'));
    await ev(`fake.plug([])`); await click('#fl-read'); assert.match(await text('#fl-msg'), /not come back yet/);
    await ev(`fake.plug(${JSON.stringify([F.port({ name: 'COM3' }), F.port({ name: 'COM9', serial: 'S1' })])})`); await click('#fl-read'); assert.deepEqual((await calls('read_node')).at(-1), { port: 'COM9' }); assert.ok(await seen('#setup'));
  },
  async 'USB: the list says which node is on each port'() {
    const a = F.port({ name: 'COM7', serial: 'S7' }), c = F.port({ name: 'COM9', serial: 'S9' }), d = F.port({ name: 'COM11' });
    const reads = { COM7: F.nodeRead({ port: 'COM7', node: F.info({ name: 'Attic', board: 'rak-4631-nrf52840', fw: '0.28.0' }) }),
                    COM9: F.nodeRead({ port: 'COM9', node: F.info({ id: F.NEAR, name: 'Porch', board: 'generic-promicro-nrf52840', fw: '0.27.3-2-g5f230a0' }) }), COM11: 'fail' };
    await fresh({ snap: F.nothing(), ports: [a, c, d], reads }); assert.doesNotMatch(await text('#usb'), /Attic|Porch/);
    await press('Show which node is on each port'); await until(`/Porch/.test(document.querySelector('#usb').textContent) && !busy`);
    assert.deepEqual((await calls('read_node')).map(x => x.port), ['COM7', 'COM9', 'COM11'], 'one after the other');
    assert.match(await text('#usb'), /COM7\s*Attic · \w{8} · RAK WisBlock 4631 · 0\.28\.0/); assert.match(await text('#usb'), /COM9\s*Porch · \w{8} · Generic Pro Micro.* · 0\.27\.3-2/);
    assert.match(await text('#usb'), /COM11\s*No node answered/); assert.ok(!await seen('#usbwho'), 'nothing left to ask');
    // unplugged and back on another port, in its bootloader: the board is known by its USB serial number
    await ev(`fake.reads = { COM4: 'fail' }; fake.plug(${JSON.stringify([F.port({ name: 'COM4', serial: 'S9' })])})`); await sleep(60);
    assert.doesNotMatch(await text('#usb'), /Attic/); assert.match(await text('#usb'), /COM4\s*Last read as Porch \(Generic Pro Micro/);
    // the gateway's port is never asked
    await fresh({ snap: F.mesh({ via: 'USB COM7' }), ports: [a, c], reads }); await click('#tab-fw'); await press('Show which node is on each port');
    await until(`/Porch/.test(document.querySelector('#fwusb').textContent) && !busy`); assert.deepEqual((await calls('read_node')).map(x => x.port), ['COM9']);
  },
  async 'USB: firmware for another board than the node says is stopped, with a way past'() {
    const start = { snap: F.nothing(), ports: [F.port({ serial: 'S1' })], read: F.nodeRead({ node: F.info({ name: 'Attic', board: 'rak-4631-nrf52840' }) }) };
    // not read before: the node is asked first
    await fresh(start); await press('Install firmware…'); assert.equal(await ev(`document.querySelector('#fl-board').value`), '');
    await choose('#fl-board', 'generic-promicro-nrf52840'); await click('#fl-go'); await until(`!document.querySelector('#fl-forcerow').hidden`);
    assert.match(await text('#fl-msg'), /Attic, says it is a RAK WisBlock 4631\. You chose the firmware for a Generic Pro Micro/); assert.deepEqual(await calls('node_flash'), []);
    assert.equal((await calls('read_node')).length, 1);
    // the right board: goes ahead, and the node is not asked a second time within the minute
    await choose('#fl-board', 'rak-4631-nrf52840'); assert.ok(!await seen('#fl-forcerow')); await click('#fl-go'); await until(`fake.calls.some(c => c[0] === 'node_flash')`);
    assert.equal((await calls('read_node')).length, 1); assert.equal((await calls('node_flash'))[0].board, 'rak-4631-nrf52840');
    // past the check, for a node that says the wrong thing
    await fresh(start); await press('Install firmware…'); await choose('#fl-board', 'generic-promicro-nrf52840'); await click('#fl-go'); await until(`!document.querySelector('#fl-forcerow').hidden`);
    await click('#fl-force'); await click('#fl-go'); await until(`fake.calls.some(c => c[0] === 'node_flash')`); assert.equal((await calls('node_flash'))[0].board, 'generic-promicro-nrf52840');
    // read once, the board is filled in the next time the window opens
    await fresh(start); await press('Read'); await click('#readclose'); await press('Install firmware…'); assert.equal(await ev(`document.querySelector('#fl-board').value`), 'rak-4631-nrf52840');
    // a blank board has nothing to say: no check
    await fresh({ ...start, read: null, fail: { read_node: 'no answer' } }); await press('Install firmware…'); await choose('#fl-board', 'generic-promicro-nrf52840'); await click('#fl-go');
    await until(`fake.calls.some(c => c[0] === 'node_flash')`);
    // in its bootloader, but known by its USB serial number from before
    await fresh({ ...start, fail: { read_node: 'no answer' } }, { usbnodes: JSON.stringify({ S1: { id: F.NEAR, name: 'Attic', board: 'rak-4631-nrf52840' } }) });
    await press('Install firmware…'); assert.equal(await ev(`document.querySelector('#fl-board').value`), 'rak-4631-nrf52840');
    await choose('#fl-board', 'generic-promicro-nrf52840'); await click('#fl-go'); await until(`!document.querySelector('#fl-forcerow').hidden`); assert.match(await text('#fl-msg'), /says it is a RAK WisBlock 4631/);
  },
  async 'with a gateway running, a plugged-in board is updated from the Firmware update tab'() {
    const heltec = F.port({ name: 'COM68', family: 'esp32' }), mesh = F.mesh({ via: 'USB COM7' });
    await fresh({ snap: mesh, ports: [F.port()] }); await click('#tab-fw'); assert.match(await text('#fwusb'), /COM7.*gateway.*Stop gateway/i); assert.doesNotMatch(await text('#fwusb'), /Install firmware/);
    await ev(`fake.plug(${JSON.stringify([F.port(), heltec])})`); await sleep(40); await emit(mesh); assert.match(await text('#fwusb'), /COM68.*ESP32 board.*Install firmware/);
    await press('Install firmware…'); assert.match(await text('#fl-title'), /COM68/); await choose('#fl-board', 'heltec-v4-esp32s3'); await click('#fl-go');
    assert.deepEqual(await calls('node_flash'), [{ port: 'COM68', board: 'heltec-v4-esp32s3', erase: false }]);
    await fresh({ snap: F.nothing(), ports: [heltec] }); await click('#tab-fw'); assert.match(await text('#fwusb'), /COM68.*Install firmware/);
    await fresh({ snap: F.nothing() }); await click('#tab-fw'); assert.match(await text('#fwusb'), /No board is plugged in/);
  },
  async 'a board that takes no update by radio says to use the cable'() {
    await fresh({ snap: withNode(NEAR, { status: F.status({ id: NEAR, board: 'heltec-v4-esp32s3' }) }) }); await click('#tab-fw'); await pickNode(NEAR);
    assert.match(await text('#rightbd'), /Heltec V4.*only by USB cable/); assert.ok(!await seen('#fwsend')); await pickNode(FAR); assert.ok(await seen('#fwsend'));
  },
  async 'a node whose board is not known yet can be called a Heltec'() {
    await fresh(); await click('#tab-fw'); await pickNode(NEAR); assert.match(await ev(`document.querySelector('#fwboard').textContent`), /Heltec V4.*T-Deck/);
    await choose('#fwboard', 'heltec-v4-esp32s3'); assert.match(await text('#rightbd'), /Heltec V4.*only by USB cable/); assert.ok(!await seen('#fwsend'));
    await pickNode(OLD); assert.ok(await seen('#fwsend')); await pickNode(NEAR); assert.ok(!await seen('#fwsend'), 'remembered');
    await click('#fwother'); assert.ok(await seen('#fwsend')); assert.equal(await ev(`document.querySelector('#fwboard').value`), ''); assert.deepEqual(await calls('fw_start'), []);
  },
  async 'a node read over USB can be updated, with its board already chosen'() {
    await fresh({ snap: F.nothing(), ports: [F.port({ family: 'esp32' })], read: F.nodeRead({ node: F.info({ board: 'heltec-v4-esp32s3' }) }) }); await press('Read'); await click('#readflash');
    assert.ok(!await seen('#readdlg')); assert.equal(await ev(`document.querySelector('#fl-board').value`), 'heltec-v4-esp32s3'); assert.ok(await enabled('#fl-go'));
    await fresh({ snap: F.nothing(), ports: [F.port()], read: F.nodeRead() }); await press('Read'); await click('#readflash'); assert.equal(await ev(`document.querySelector('#fl-board').value`), ''); assert.ok(!await enabled('#fl-go'));
    await fresh({ snap: F.nothing(), ble: [F.ble()], read: F.nodeRead({ node: F.info() }) }); await click('#scan'); await press('Read'); assert.ok(!await seen('#readflash'), 'over USB only');
  },
  async 'while firmware is written the window cannot be closed, and a failure says what to do'() {
    await fresh({ snap: F.nothing(), ports: [F.port({ family: 'esp32' })], slow: { node_flash: 400 }, fail: { node_flash: 'The board does not take the firmware. Hold its BOOT button' } }); await press('Install firmware…');
    assert.ok(await seen('#fl-erase')); assert.match(await text('#fl-board'), /T-Deck/); await choose('#fl-board', 'heltec-v4-esp32s3'); await click('#fl-erase'); await click('#fl-go');
    await event('flash', F.flash({ pct: 42 })); assert.match(await text('#fl-msg'), /Writing the firmware, 42%.*Leave the board plugged in/); assert.ok(!await enabled('#fl-close')); assert.ok(!await seen('#fl-board'));
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); assert.ok(await seen('#flashdlg'), 'Escape closed it');
    await until(`/BOOT button/.test(document.querySelector('#fl-msg').textContent)`); assert.ok(await enabled('#fl-close')); assert.ok(await enabled('#fl-go')); assert.ok(await seen('#fl-board')); assert.equal((await calls('node_flash'))[0].erase, true);
  },
  async 'without a key nothing can be sent'() {
    const snap = F.mesh({ key_pub: null }); for (const v of Object.values(snap.nodes)) v.acl = '';
    await fresh({ snap }); await pickNode(NEAR); assert.match(await text('#settings'), /load the controller key/); await click('#tab-fw'); await pickNode(NEAR); assert.ok(!await enabled('#fwsend')); assert.match(await text('#fwprog'), /Load the controller key/);
  },

  // ---- the map ----
  async 'a node is placed by a click on the map, and taken off again'() {
    await fresh(); await press('Map'); await clickEl(`document.querySelector('#tray button[data-place="${NEAR}"]')`, 'Place');
    const [x, y] = await ev(`(r => [r.x + r.width / 2, r.y + r.height * 0.7])(document.querySelector('#map').getBoundingClientRect())`); await mouse(x, y); await sleep(80);
    const p = await calls('place_node'); assert.equal(p.length, 1); assert.equal(p[0].id, NEAR); assert.ok(!await seen('#placing')); assert.ok(await seen('#ctx'));
    await press('Remove from the map'); assert.equal((await calls('place_node'))[1].lat, null);
  },
  async 'nodes at the same place are drawn apart, each link a line of its own'() {
    const here = { lat: 37.8, lon: -122.4, ts: 1 };
    await fresh({ placed: { [GW]: here, [NEAR]: here, [FAR]: here } }); await press('Map'); await sleep(80);
    const at = await ev(`hits.filter(h => h.node && h.p.kind === 'placed').map(h => [h.x, h.y])`); assert.equal(at.length, 3);
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) assert.ok(Math.hypot(at[i][0] - at[j][0], at[i][1] - at[j][1]) > 25, 'two nodes lie on each other');
    const lines = await ev(`hits.filter(h => h.link && !h.guess).map(h => Math.hypot(h.x1 - h.x2, h.y1 - h.y2))`); assert.ok(lines.length); assert.ok(lines.every(d => d > 25), 'a link of no length');
    // one node alone stays on its point
    await fresh({ placed: { [GW]: here } }); await press('Map'); await sleep(80);
    const [one, mid] = await ev(`[hits.filter(h => h.node && h.p.kind === 'placed').map(h => [h.x, h.y])[0], toXY(37.8, -122.4)]`);
    assert.ok(Math.hypot(one[0] - mid[0], one[1] - mid[1]) < 1);
  },
  async 'a mobile node is not asked for its place'() {
    const near = { [GW]: { lat: 37.8, lon: -122.4, ts: 1 } }, tray = id => ev(`!!document.querySelector('#tray [data-place="${id}"]')`);
    await fresh({ placed: near }); await press('Map'); assert.ok(await tray(NEAR)); await click(`#tray [data-mobile="${NEAR}"]`); assert.ok(!await tray(NEAR)); assert.ok(await tray(FAR));
    await ev(`selected = '${NEAR}'; setKey = null; render()`); assert.match(await text('#dinfo'), /On the map mobile, now near/); assert.deepEqual(await calls('place_node'), []);
    assert.deepEqual(await calls('node_mobile'), [{ id: NEAR, mobile: true }]);
    await click('#mapmobile'); assert.ok(await tray(NEAR)); assert.match(await text('#dinfo'), /estimated/);
    // a carried board is mobile by itself, until it is placed
    await emit(withNode(NEAR, { status: F.status({ id: NEAR, board: 'lilygo-tdeck-esp32s3' }) })); await ev(`delete mobileSet['${NEAR}']; render()`); assert.ok(!await tray(NEAR)); assert.match(await text('#dinfo'), /On the map mobile/);
    await ev(`startPlacing('${NEAR}')`); await type('#placell', '37.81, -122.41'); await click('#placeset'); await sleep(60); assert.match(await text('#dinfo'), /placed by you/);
    assert.deepEqual((await calls('node_mobile')).at(-1), { id: NEAR, mobile: false });
    // marked mobile again, its old place counts neither for itself nor for estimating others
    await click('#mapmobile'); assert.match(await text('#dinfo'), /On the map mobile/); assert.ok(!await ev(`Object.values(positions()).some(p => (p.from || []).some(f => f.id === '${NEAR}'))`)); assert.notEqual(await ev(`positions()['${NEAR}']?.kind`), 'placed');
  },
  async 'what was said about mobile nodes is there after a start'() {
    await fresh({ mobile: { [NEAR]: true, [FAR]: false } }); await press('Map'); assert.ok(!await seen(`#tray [data-place="${NEAR}"]`)); assert.ok(await seen(`#tray [data-place="${FAR}"]`));
    await fresh({ fail: { node_mobile: 'The disk is full' } }); await ev(`window.alert = (t) => { window.told = String(t); }`); await press('Map'); await click(`#tray [data-mobile="${NEAR}"]`); assert.equal(await ev('window.told'), 'The disk is full'); assert.ok(await seen(`#tray [data-place="${NEAR}"]`));
  },
  async 'a location is picked on the map and only then sent'() {
    await fresh({ placed: { [GW]: { lat: 37.8, lon: -122.4, ts: 1 } } }); await pickNode(NEAR); await click('#locpick'); assert.ok(await seen('#placing'));
    const [x, y] = await ev(`(r => [r.x + r.width / 2, r.y + r.height * 0.7])(document.querySelector('#map').getBoundingClientRect())`); await mouse(x, y); await sleep(60);
    const c = await ev(`document.getElementById('s-loc').value`); assert.match(c, /^[0-9A-Z]{6}$/); assert.deepEqual(await calls('node_command'), []);
    await click('[data-send=loc]'); assert.deepEqual((await calls('node_command'))[0], { id: NEAR, what: 'loc', value: c });
  },

  // ---- ping ----
  async 'a ping shows the route out and back, hop by hop'() {
    await fresh({ snap: pingMesh() }); await pickNode(NEAR); assert.ok(await enabled('#pingnow')); await click('#pingnow');
    assert.deepEqual(await calls('node_ping'), [{ id: NEAR }]);
    await emit(pingMesh(F.ping({ sent_ts: Math.floor(Date.now() / 1000), state: 'waiting', ms: null }))); assert.match(await text('#pingbox'), /waiting for the answer/); assert.ok(!await enabled('#pingnow'), 'one at a time');
    await emit(pingMesh(answeredPing())); const t = await text('#pingbox');
    assert.match(t, /Answered in 1\.8 s/); assert.match(t, /Way out: 2 hops.*Desk.*Solar.*-97 dBm, SNR -4 dB.*one way.*Ridge.*-71 dBm, SNR 9 dB/); assert.match(t, /Way back: 2 hops.*Ridge.*ABCD1234.*-88 dBm.*Desk.*-60 dBm/, 'a node the gateway does not know shows by its id');
    assert.ok(await enabled('#pingnow'));
    // the gateway node itself has no ping
    await pickNode(GW); assert.equal(await text('#pingbox'), '');
  },
  async 'earlier pings show the route the gateway held, and which ones the app sent'() {
    const rows = [F.pingRow({ ts: 3000, ms: null, auto: true, route: null }), F.pingRow({ ts: 2000, ms: null, auto: true, route: { via: FAR, cost: 412, hops: 2 } }),
      F.pingRow({ ts: 1000, auto: true, route: { via: NEAR, cost: 100, hops: 1 }, out: answeredPing().out, back: answeredPing().back })];
    await fresh({ snap: pingMesh(), pings: rows }); await pickNode(NEAR); await click('#pingold summary'); await until(`!!document.querySelector('#pingrows table')`);
    const cells = await ev(`[...document.querySelectorAll('#pingrows tbody tr')].map(r => [...r.children].slice(0, 3).map(c => c.textContent.replace(/\\s+/g, ' ').trim()))`);
    assert.match(cells[0][0], /auto$/); assert.equal(cells[0][1], 'no route'); assert.match(cells[1][1], /^through .+, 2 hops cost 412$/); assert.equal(cells[2][1], 'direct cost 100');
    assert.deepEqual(cells.map((c) => c[2]), ['no answer', 'no answer', '1.8 s']);
    // pings from before the route was kept: nothing is claimed about the route
    await fresh({ snap: pingMesh(), pings: [F.pingRow({ ts: 900, ms: null })] }); await pickNode(NEAR); await click('#pingold summary'); await until(`!!document.querySelector('#pingrows table')`);
    assert.equal(await ev(`document.querySelector('#pingrows tbody tr').children[1].textContent`), '');
  },
  async 'pinging the mobile nodes is a setting, off until asked for'() {
    await fresh(); await click('#setbtn'); assert.equal(await ev(`document.getElementById('c-ping-min').value`), '0');
    await type('#c-ping-min', '1'); await click('#confsave'); assert.deepEqual(await calls('settings_set'), [{ value: F.conf({ ping_min: 1 }) }]);
  },
  async 'a ping is not offered where the firmware cannot do it'() {
    const s = pingMesh(); s.nodes[NEAR].status.fw = '0.24.4'; await fresh({ snap: s }); await pickNode(NEAR);
    assert.ok(!await enabled('#pingnow')); assert.match(await text('#pingbox'), /This node runs 0\.24\.4\. It answers a ping from firmware 0\.25\.0 on/);
    const g = pingMesh(); g.nodes[GW].status.fw = '0.24.2-3-gb7918a4'; await emit(g); assert.match(await text('#pingbox'), /The gateway node runs 0\.24\.2-3-gb7918a4/); assert.ok(!await enabled('#pingnow'));
    const d = pingMesh(); d.nodes[NEAR].status.fw = '0.24.4-2-g1234567'; await emit(d); assert.ok(await enabled('#pingnow'), 'a build after 0.24.4 has it');
    await emit(pingMesh(null, { fw: F.fw({ target: FAR }) })); assert.ok(!await enabled('#pingnow')); assert.match(await text('#pingbox'), /firmware image is being sent/);
  },
  async 'a ping that fails says why, and earlier pings can be looked up'() {
    await fresh({ snap: pingMesh(), fail: { node_ping: 'Wait for the earlier pings to end' } }); await pickNode(NEAR); await click('#pingnow'); await until(`/earlier pings to end/.test(document.querySelector('#pingmsg').textContent)`);
    await emit(pingMesh(F.ping({ sent_ts: Math.floor(Date.now() / 1000) - 31, state: 'no answer', ms: null }))); assert.match(await text('#pingbox'), /No answer/); assert.doesNotMatch(await text('#pingbox'), /printed no result/);
    await emit(pingMesh(F.ping({ sent_ts: Math.floor(Date.now() / 1000) - 50, state: 'no answer', ms: null, silent: true }))); assert.match(await text('#pingbox'), /gateway node printed no result at all/);
    await ev(`fake.pings = ${JSON.stringify([F.pingRow({ ts: 1000, ms: 2300, out: answeredPing().out, back: answeredPing().back }), F.pingRow({ ts: 900, ms: null })])}`);
    await click('#pingold summary'); await until(`!!document.querySelector('#pingrows table')`); const t = await text('#pingrows');
    assert.match(t, /2\.3 s.*Solar.*-97\/-4 \(one way\) → Ridge.*-71\/9/); assert.match(t, /no answer/);
    await emit(pingMesh(F.ping({ sent_ts: Math.floor(Date.now() / 1000) - 50, state: 'no answer', ms: null, silent: true }))); assert.ok(await seen('#pingrows table'), 'the list stays open when the page is drawn again');
  },

  // ---- firmware update ----
  async 'several nodes: none is ticked, the farthest goes first, and each is sent and installed in turn'() {
    await fresh({ snap: queueMesh(), fwver: '0.25.0' }); await click('#tab-fw'); await press('Update several nodes…');
    assert.equal(await ev(`document.querySelectorAll('#fwqbd input:checked').length`), 0, 'nothing ticked by default'); assert.ok(!await enabled('#fwqyes'));
    assert.deepEqual(await ev(`[...document.querySelectorAll('#fwqbd input')].map(e => e.dataset.id)`), [FAR, NEAR], 'farthest first');
    assert.match(await text('#fwqbd'), /Attic.*not approved for commands/); assert.match(await text('#fwqbd'), /Barn.*board is not known/);
    await click(`#fwqbd input[data-id="${NEAR}"]`); assert.equal(await text('#fwqwarn'), ''); await click(`#fwqbd input[data-id="${FAR}"]`); assert.match(await text('#fwqwarn'), /battery below 20%/);
    await click('#fwqyes'); await until(`fake.calls.some(c => c[0] === 'fw_start')`);
    assert.deepEqual(await calls('fw_start'), [{ id: FAR, board: 'rak-4631-nrf52840', file: null, label: 'RAK WisBlock 4631' }]);
    assert.match(await text('#fwq'), /Updating several nodes.*Solar.*image being sent.*Ridge.*waiting/);
    // the image goes over; nothing more is asked of the node meanwhile
    await emit(queueMesh({ fw: F.fw({ target: FAR }) })); await sleep(40); assert.deepEqual(await calls('fw_install'), []);
    await emit(queueMesh({ fw: F.fw({ target: FAR, phase: 'staged', have: 1834 }) })); await until(`fake.calls.some(c => c[0] === 'fw_install')`); assert.match(await text('#fwq'), /Solar.*installing, then on trial/);
    // running the new firmware on trial is not yet the end of this node
    const inst = (id, at, o, st) => queueMesh({ fw: F.fw({ target: id, phase: 'installing', have: 1834, install: F.install(at, o, st) }) });
    await emit(inst(FAR, 4, { mood: 'good', title: 'The node runs 0.20.0', trial_until: Math.floor(Date.now() / 1000) + 400 })); await sleep(40); assert.equal((await calls('fw_start')).length, 1);
    await emit(inst(FAR, 5, { mood: 'good', title: 'Update finished', over: true })); await until(`fake.calls.filter(c => c[0] === 'fw_start').length === 2`);
    assert.equal((await calls('fw_start'))[1].id, NEAR); assert.match(await text('#fwq'), /Solar.*updated.*Ridge.*image being sent/);
    await emit(queueMesh({ fw: F.fw({ target: NEAR, phase: 'staged', have: 1834 }) })); await until(`fake.calls.filter(c => c[0] === 'fw_install').length === 2`);
    await emit(inst(NEAR, 5, { mood: 'good', title: 'Update finished', over: true })); await until(`/All nodes on the list are updated/.test(document.querySelector('#fwq').innerText)`);
    await press('Close this list'); assert.ok(await seen('#fwqopen'));
  },
  async 'several nodes: the first failure stops the list'() {
    const go = async () => { await fresh({ snap: queueMesh(), fwver: '0.25.0' }); await click('#tab-fw'); await press('Update several nodes…'); await click(`#fwqbd input[data-id="${NEAR}"]`); await click(`#fwqbd input[data-id="${FAR}"]`); await click('#fwqyes'); await until(`fake.calls.some(c => c[0] === 'fw_start')`); };
    await go(); await emit(queueMesh({ fw: F.fw({ target: FAR, phase: 'failed', text: 'The node does not answer.' }) })); await until(`/stopped at a node that failed/.test(document.querySelector('#fwq').innerText)`);
    assert.match(await text('#fwq'), /Solar.*failed: The node does not answer\..*Ridge.*waiting/); await emit(queueMesh()); await sleep(60); assert.equal((await calls('fw_start')).length, 1, 'the next node is not started');
    // a node that went back to its old firmware
    await go(); await emit(queueMesh({ fw: F.fw({ target: FAR, phase: 'staged', have: 1834 }) })); await until(`fake.calls.some(c => c[0] === 'fw_install')`);
    await emit(queueMesh({ fw: F.fw({ target: FAR, phase: 'installing', have: 1834, install: F.install(3, { mood: 'warn', title: 'The node went back to its old firmware', over: true }, 'bad') }) }));
    await until(`/stopped at a node that failed/.test(document.querySelector('#fwq').innerText)`); assert.match(await text('#fwq'), /Solar.*went back to its old firmware/); assert.equal((await calls('fw_start')).length, 1);
    // the app refuses to start one
    await fresh({ snap: queueMesh(), fwver: '0.25.0', fail: { fw_start: 'Load the controller key first' } }); await click('#tab-fw'); await press('Update several nodes…'); await click(`#fwqbd input[data-id="${NEAR}"]`); await click('#fwqyes');
    await until(`/stopped at a node that failed/.test(document.querySelector('#fwq')?.innerText || '')`); assert.match(await text('#fwq'), /Ridge.*failed: Load the controller key first/);
    // stopped by hand: the running transfer goes on, no further node starts
    await go(); await press('Stop the list'); assert.match(await text('#fwq'), /The list was stopped/); assert.deepEqual(await calls('fw_stop'), []);
    await emit(queueMesh({ fw: F.fw({ target: FAR, phase: 'staged', have: 1834 }) })); await sleep(60); assert.deepEqual(await calls('fw_install'), [], 'nothing is installed after the stop');
  },
  async 'several nodes: only nodes that can be updated by radio and are behind can be ticked'() {
    const s = queueMesh(); s.nodes[NEAR].status.fw = '0.24.4'; s.nodes[FAR].status.board = 'heltec-v4-esp32s3';
    await fresh({ snap: s, fwver: '0.24.4' }); await click('#tab-fw'); await until(`fwVer === '0.24.4'`); await press('Update several nodes…');
    assert.equal(await ev(`document.querySelectorAll('#fwqbd input').length`), 0); assert.match(await text('#fwqbd'), /Ridge.*already runs 0\.24\.4/); assert.match(await text('#fwqbd'), /Solar.*by USB cable only/); assert.match(await text('#fwqver'), /0\.24\.4/);
    await click('#fwqno'); await emit(sending()); assert.ok(!await enabled('#fwqopen'), 'not while a transfer runs');
  },
  async 'firmware: the board has to be chosen, and is remembered for the node'() {
    await fresh(); await click('#tab-fw'); await pickNode(NEAR); assert.ok(!await enabled('#fwsend'), 'no board is assumed');
    await ev(`(e => { e.value = 'rak-4631-nrf52840'; e.dispatchEvent(new Event('change')); })(document.getElementById('fwboard'))`); await click('#fwsend');
    assert.deepEqual(await calls('fw_start'), [{ id: NEAR, board: 'rak-4631-nrf52840', file: null, label: 'RAK WisBlock 4631' }]);
    await pickNode(OLD); assert.equal(await ev(`document.getElementById('fwboard').value`), ''); await pickNode(NEAR); assert.equal(await ev(`document.getElementById('fwboard').value`), 'rak-4631-nrf52840');
  },
  async 'firmware: a node that reports its board needs no choice'() {
    const says = board => withNode(NEAR, { status: F.status({ id: NEAR, name: 'Ridge', board }) });
    await fresh({ snap: says('rak-4631-nrf52840') }); await pickNode(NEAR); assert.match(await text('#dinfo'), /Board RAK WisBlock 4631/);
    await click('#tab-fw'); await pickNode(NEAR); assert.ok(!await enabled('#fwboard')); assert.match(await text('#fwform'), /reports its board: RAK WisBlock 4631/); await click('#fwsend');
    assert.equal((await calls('fw_start'))[0].board, 'rak-4631-nrf52840');
    await emit(says(null)); assert.equal(await ev(`document.getElementById('fwboard').value`), 'rak-4631-nrf52840', 'remembered'); assert.ok(await enabled('#fwboard'));
    await emit(says('heltec-v3-esp32s3')); assert.match(await text('#rightbd'), /Heltec V3.*only by USB cable/); assert.ok(!await seen('#fwsend'));
    await emit(says('#99')); assert.match(await text('#fwform'), /#99.*no image for it/); assert.ok(!await enabled('#fwsend'));
  },
  async 'a node shows the noise it hears'() {
    const hears = async (...n) => { await fresh({ snap: withNode(NEAR, { status: F.status({ id: NEAR, name: 'Ridge', nbrs: n.map(([rssi, snr]) => F.nbr({ id: OLD, rssi, snr })) }) }) }); await pickNode(NEAR); return text('#dinfo'); };
    assert.match(await hears([-68, -4], [-60, 2], [-30, 12]), /about -69 dBm · very high/);
    assert.match(await hears([-101, 3]), /about -106 dBm · normal/); assert.match(await hears([-97, 0]), /about -100 dBm · high/);
    assert.match(await hears([-60, 11]), /not known: it hears only strong neighbours/); assert.match(await hears([-105, 9]), /below -115 dBm · normal/);
    // newer firmware measures it
    const says = async (dbm) => { await fresh({ snap: withNode(NEAR, { status: F.status({ id: NEAR, name: 'Ridge', noise_dbm: dbm, nbrs: [F.nbr({ id: OLD, rssi: -47, snr: 11 })] }) }) }); await pickNode(NEAR); return text('#dinfo'); };
    assert.match(await says(-113), /-113 dBm · normal/); assert.match(await says(-72), /-72 dBm · very high/);
    // only strong ones now: the last measurement counts, for a day
    const later = async (age, dbm) => { const s = withNode(NEAR, { status: F.status({ id: NEAR, name: 'Ridge', nbrs: [F.nbr({ id: OLD, rssi: -47, snr: 11 })] }) }); s.nodes[NEAR].noise = [s.now - age, dbm]; await fresh({ snap: s }); await pickNode(NEAR); return text('#dinfo'); };
    assert.match(await later(1800, -86), /about -86 dBm · very high.*measured 30 min ago/); assert.match(await later(90000, -86), /not known/); assert.match(await later(1800, -40), /not known/);
    assert.doesNotMatch(await hears(), /Noise/); assert.doesNotMatch(await hears([null, null]), /Noise/);
  },
  async 'every board has one name everywhere'() {
    const file = f => fs.readFileSync(path.join(ROOT, f), 'utf8'), sorted = m => [...m].map(x => x[1]).sort();
    const names = sorted(file('lib/mesh/board_id.h').matchAll(/^ +"([a-z0-9-]+)",$/gm)), ini = file('platformio.ini').split(/^(?=\[env:)/m).filter(e => /-DAGN_BOARD_/.test(e) && !/^\[env:lilygo-tdeck-nodeonly\]/.test(e));   // a second build for the same board, for development
    assert.deepEqual(ini.map(e => e.match(/^\[env:(.+)\]/)[1]).sort(), names, 'platformio.ini');
    await fresh(); assert.deepEqual((await ev(`FW_BOARDS.concat(OTHER_BOARDS).map(b => b[0])`)).sort(), names, 'the app');
    const radio = ini.filter(e => /-DAGN_FW_LOADER/.test(e)).map(e => e.match(/^\[env:(.+)\]/)[1]).sort();
    assert.deepEqual((await ev(`FW_BOARDS.map(b => b[0])`)).sort(), radio, 'the app: boards updated by radio');
    assert.deepEqual(sorted(file('web/index.html').match(/<select id="rem_fw_board">[\s\S]*?<\/select>/)[0].matchAll(/value="([^"]+)"/g)), radio, 'the web page');
    // what people see starts with the manufacturer, as the name does
    const seen = [...await ev(`FW_BOARDS.concat(OTHER_BOARDS)`), ...['web/index.html', 'controller/internal/httpd/index.html'].flatMap(f => [...file(f).matchAll(/<option value="([a-z0-9]+-[a-z0-9]+-[a-z0-9]+)">([^<]+)/g)].map(m => [m[1], m[2]]))];
    assert.ok(seen.length > 30); assert.deepEqual(seen.filter(([k, label]) => label !== 'WHY2025 badge' && !label.startsWith('WHY2025 badge ') && label.toLowerCase().split(' ')[0] !== k.split('-')[0]), [], 'names people see');
    // sorted, and none preselected
    const lists = [await ev(`FW_BOARDS.map(b => b[1])`), await ev(`OTHER_BOARDS.map(b => b[1])`)];
    for (const [f, id] of [['web/index.html', 'board'], ['web/index.html', 'rem_fw_board'], ['controller/internal/httpd/index.html', 'fl_board']]) {
      const o = [...file(f).match(new RegExp(`<select id="${id}">[\\s\\S]*?</select>`))[0].matchAll(/<option value="([^"]*)"[^>]*>([^<]+)/g)];
      assert.equal(o[0][1], '', id + ': nothing preselected'); lists.push(o.slice(1).map(m => m[2]));
    }
    for (const l of lists) assert.deepEqual(l, [...l].sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1), 'sorted');
  },
  async 'firmware: a file is sent as it is'() {
    await fresh(); await click('#tab-fw'); await pickNode(NEAR); await setFile('#fwfile', 'my.app.bin', [0, 1, 254, 255]); await click('#fwsend');
    assert.deepEqual(await calls('fw_start'), [{ id: NEAR, board: null, file: Buffer.from([0, 1, 254, 255]).toString('base64'), label: 'my.app.bin' }]);
  },
  async 'firmware: a failure to start is shown and can be tried again'() {
    await fresh({ fail: { fw_start: 'Could not download it' } }); await click('#tab-fw'); await pickNode(NEAR); await setFile('#fwfile', 'a.bin', [1]); await click('#fwsend'); await sleep(40);
    assert.match(await text('#fwprog'), /Could not download it/); assert.ok(await enabled('#fwsend'));
  },
  async 'firmware: progress, then stop'() {
    await fresh({ snap: sending() }); await click('#tab-fw'); assert.match(await text('#rightbd'), /Ridge.*612 of 1834 chunks.*about 23 min left/); assert.match(await text('#gwbar'), /Sending firmware to Ridge/);
    const filled = () => ev(`(b => b.firstElementChild.getBoundingClientRect().width / b.clientWidth)(document.querySelector('.bar'))`);
    assert.ok(Math.abs(await filled() - 612 / 1834) < 0.02, 'the bar shows a third: ' + await filled());
    assert.ok(!await enabled('#fwsend')); assert.ok(!await enabled('#fwgo')); await emit(sending({ have: 700, text: '700 of 1834 chunks' })); assert.match(await text('#fwprog'), /700 of 1834/);
    await click('#fwstop'); assert.equal((await calls('fw_stop')).length, 1); await emit(sending({ phase: 'stopped', text: 'Stopped.' })); assert.ok(!await enabled('#fwstop')); assert.ok(!/min left/.test(await text('#fwprog')));
  },
  async 'firmware: installing is asked about first'() {
    await fresh({ snap: staged() }); await click('#tab-fw'); await click('#fwgo'); assert.match(await text('#fwgodlg'), /Ridge.*RAK4631/); await click('#fwgono'); assert.deepEqual(await calls('fw_install'), []);
    await click('#fwgo'); await click('#fwgoyes'); assert.equal((await calls('fw_install')).length, 1); assert.ok(!await seen('#fwgodlg'));
  },
  async 'firmware: the question says what happens and that it cannot be stopped'() {
    await fresh({ snap: staged() }); await click('#tab-fw'); await click('#fwgo'); assert.match(await text('#fwgodlg'), /cannot be stopped.*one to two minutes.*puts the old one back by itself/); assert.equal(await text('#fwgowarn'), '');
    const low = staged(); low.nodes[NEAR].status.batt_pct = 14; low.nodes[NEAR].status.batt_mv = 3700;
    await fresh({ snap: low }); await click('#tab-fw'); await click('#fwgo'); assert.match(await text('#fwgowarn'), /14% \(3\.70 V\).*charge the node first/);
  },
  async 'firmware: an install is told step by step'() {
    const steps = () => ev(`[...document.querySelectorAll('.steps li')].map(e => e.className).join()`), soon = Math.floor(Date.now() / 1000) + 400;
    await fresh({ snap: staged() }); await click('#tab-fw'); await click('#fwgo'); await click('#fwgoyes'); await emit(installing(0, { title: 'Sending the install command' }));
    assert.match(await text('#inst'), /Sending the install command/); assert.equal(await steps(), 'now,todo,todo,todo,todo');
    await emit(installing(1)); assert.equal(await steps(), 'done,now,todo,todo,todo'); assert.match(await text('#gwbar'), /Installing on Ridge.*restarting/); assert.ok(!await enabled('#fwgo')); assert.ok(!await enabled('#fwsend'));
    const a = await text('#instclock'); assert.match(a, /1:\d\d since/); await until(`document.querySelector('#instclock').textContent.replace(/\\s+/g, ' ').trim() !== ${JSON.stringify(a)}`);   // the clock runs
    await emit(installing(4, { mood: 'good', title: 'The node runs 0.20.0', trial_until: soon })); assert.match(await text('#inst'), /runs 0\.20\.0.*about 7 min left/); assert.match(await text('#leftbd'), /on trial/); assert.doesNotMatch(await text('#gwbar'), /Installing/);
    await emit(installing(5, { mood: 'good', title: 'Update finished', over: true })); assert.equal(await steps(), 'done,done,done,done,done'); assert.ok(!await seen('#instclock')); assert.match(await text('#leftbd'), /updated/);
  },
  async 'firmware: an install that did not start can be pressed again'() {
    const s = installing(0, { mood: 'warn', title: 'The install did not start', over: true }, 'bad'); s.fw.phase = 'staged';
    await fresh({ snap: s }); await click('#tab-fw'); assert.match(await text('#inst'), /did not start/); assert.ok(await enabled('#fwgo'));
  },
  async 'firmware: the accepted announcement is not called applied'() {
    const last = F.outcome({ what: 'Firmware image', value: 'Pro Micro nRF52840 (0.20.0), 330 KB' }), text1 = 'The gateway connection was lost: unplugged.';
    await fresh({ snap: withNode(NEAR, { last }, sending({ phase: 'failed', text: text1, eta_s: null })) }); await click('#tab-fw');
    assert.match(await text('#fwprog'), /agreed to receive it.*not installed.*connection was lost/); assert.doesNotMatch(await text('#fwprog'), /applied/); assert.ok(!await enabled('#fwgo')); assert.ok(!await enabled('#fwstop'));
    await click('#tab-net'); await pickNode(NEAR); assert.doesNotMatch(await text('#rightbd'), /applied/);
  },
  async 'firmware: only an approved node can be updated'() {
    await fresh(); await click('#tab-fw'); for (const id of [FAR, NEW]) { await pickNode(id); await setFile('#fwfile', 'a.bin', [1]); assert.ok(!await enabled('#fwsend')); assert.match(await text('#fwprog'), /Approve this node first/); }
    await emit(withNode(FAR, { acl: 'allowed_id' })); await pickNode(FAR); await setFile('#fwfile', 'a.bin', [1]); assert.ok(await enabled('#fwsend'));
  },

  // ---- the controller key ----
  async 'the key is loaded from a file and removed in two clicks'() {
    await fresh(); await click('#keybtn'); await setFile('#keyfile', 'controller.json', Buffer.from('{"x":1}')); await until(`fake.calls.some(c => c[0] === 'key_import')`); assert.deepEqual(await calls('key_import'), [{ text: '{"x":1}' }]);
    await click('#keyforget'); assert.deepEqual(await calls('key_forget'), []); await click('#keyforget'); assert.equal((await calls('key_forget')).length, 1);
  },
};

// Every button that can be clicked does something, in each situation.
for (const [name, enter] of Object.entries(STATES)) tests[`buttons: ${name}`] = async () => {
  const dead = [];
  await enter();
  // a button that is "on" (the open tab, the chosen view) has nothing to do; behind a dialog nothing can be clicked
  const list = `(() => { const d = document.querySelector('dialog[open]'); return [...(d || document).querySelectorAll('button')].filter(b => b.checkVisibility() && !b.disabled && !(b.classList.contains('on') && b.closest('.tabs, .seg'))); })()`;
  const state = `document.documentElement.outerHTML.replace(/\\d+ (s|min) ago|in \\d+ s/g, '') + fake.calls.length + (document.activeElement.id === 'placell')`;
  const n = await ev(`${list}.length`); assert.ok(n > 3 || name.includes('dialog') || name.includes('question') || name.includes('read over'), `only ${n} buttons`);
  for (let i = 0; i < n; i++) {
    if (i) await enter();
    const label = await ev(`(b => b.textContent.trim() + (b.id ? ' #' + b.id : ''))(${list}[${i}])`), before = await ev(state);
    try { await clickEl(`${list}[${i}]`, `"${label}"`); } catch (e) { dead.push(e.message); continue; }
    if (await ev(state) === before) dead.push(`"${label}" does nothing`);
  }
  assert.deepEqual(dead, []);
};

await size(WIN.width, WIN.height);
/// Every call made must be one the native side has, with its arguments.
function checkCalls(list) {
  for (const [name, args] of list) { const c = COMMANDS[name]; assert.ok(c, `the app has no command ${name}`);
    for (const a of Object.keys(args)) assert.ok(a in c, `${name} takes no ${a}`);
    for (const [a, needed] of Object.entries(c)) if (needed) assert.ok(args[a] !== undefined, `${name} needs ${a}`); }
}
let failed = 0, ran = 0; const only = process.argv[2], [part, parts] = (process.env.PART || '1/1').split('/').map(Number);
for (const [i, [name, fn]] of Object.entries(tests).entries()) {
  if (only && !name.includes(only) || i % parts !== part - 1) continue;
  ran++;
  errors.length = 0; const t = Date.now();
  try { await fn(); checkCalls(await ev('fake.calls')); assert.deepEqual([...new Set(errors)], [], 'the page threw an error'); console.log(`ok    ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.stack || e).split('\n').slice(0, 24).join('\n      ')}`); }
}
ws.close(); const gone = new Promise(r => chrome.on('exit', r)); chrome.kill(); await Promise.race([gone, sleep(3000)]); server.close();
try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}   // the browser may still be writing
console.log(failed ? `${failed} of ${ran} FAILED` : `all ${ran} passed`); process.exit(failed || !ran ? 1 : 0);
