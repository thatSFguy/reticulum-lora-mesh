// Tests of the web page (web/) in a real browser, with a simulated mesh behind its serial port.
//
//   node test_web/run.mjs            needs Node 22+ and Chrome or Chromium (or CHROME=/path)
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path'; import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Mesh, GW, SOLAR, FAR } from './mesh.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// A made-up application image with a valid vector table, and its BLAKE2b-224 (from Python's hashlib).
const IMAGE = Buffer.from(Array.from({ length: 2000 }, (_, i) => (i * 7 + (i >> 8)) & 255)); Buffer.from('0000042001910200', 'hex').copy(IMAGE);
// A stand-in for a difference file: [old size][8 bytes of the old image's hash][0x04 ...]. The test node "applies" it by comparing.
const BASE = '1122334455667788', PATCH = Buffer.concat([Buffer.from('00100500' + BASE + '04', 'hex'), Buffer.alloc(192 * 20 + 50, 0x5a)]);
const IMAGE_HASH = '2d90c90ac405c7ad7e48e43733a50eae8b0a0090523ccf7506284916';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- web server, browser ----
const types = { '.html': 'text/html', '.js': 'text/javascript' };
const asked = [];       // every path the page asked the server for
const server = http.createServer((q, s) => {
  const p = decodeURIComponent(q.url.split('?')[0]); asked.push(p);
  if (p === '/fw/generic-promicro-nrf52840.app.bin') return s.end(IMAGE);
  if (p === '/fw/patch/generic-promicro-nrf52840-from-0.28.0-3-gabc1234.patch') return s.end(PATCH);
  const f = path.join(ROOT, 'web', p === '/' ? 'index.html' : path.normalize(p));
  fs.readFile(f, (e, d) => { s.writeHead(e ? 404 : 200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); s.end(e ? '' : d); });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const URL_ = `http://127.0.0.1:${server.address().port}/`;
const exe = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/snap/bin/chromium'].find(f => fs.existsSync(f));
if (!exe) { console.error('no Chrome or Chromium found: set CHROME'); process.exit(2); }
const profile = path.join(ROOT, '.pio', 'webtest'); fs.rmSync(profile, { recursive: true, force: true }); fs.mkdirSync(profile, { recursive: true });
const chrome = spawn(exe, ['--headless', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
let port; for (let i = 0; i < 120 && !port; i++) { await sleep(250); try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch {} }
if (!port) { console.error('the browser did not start'); chrome.kill(); process.exit(2); }
const target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page');
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
let seq = 0; const waiting = new Map(), errors = [], dialogs = []; let mesh;
const cdp = (method, params = {}) => new Promise((ok, no) => { waiting.set(++seq, { ok, no }); ws.send(JSON.stringify({ id: seq, method, params })); });
ws.onmessage = e => { const m = JSON.parse(e.data);
  if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result); }
  else if (m.method === 'Runtime.bindingCalled') mesh.write(Buffer.from(m.params.payload, 'hex'));
  else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  else if (m.method === 'Page.javascriptDialogOpening') { dialogs.push(m.params.message); cdp('Page.handleJavaScriptDialog', { accept: true }); } };
const ev = async x => { const r = await cdp('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`${x}: ${r.exceptionDetails.exception?.description}`); return r.result.value; };
const until = async (x, ms = 10000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(50)) if (await ev(x)) return; throw new Error(`timed out waiting for: ${x}`); };
const text = id => ev(`document.getElementById('${id}').textContent`);
const click = id => ev(`document.getElementById('${id}').click()`);
const rows = () => ev(`[...document.querySelectorAll('.rnode')].map(b => [...b.children].map(e => e.textContent).join(' / '))`);

// A serial port with the rules of the real one: no second open, no close while a stream is locked.
const FAKE_SERIAL = `(() => { const hex = u => [...u].map(b => b.toString(16).padStart(2, '0')).join('');
  class Port { constructor() { this.isOpen = false; }
    async open() { if (this.isOpen) throw new DOMException('The port is already open.', 'InvalidStateError');
      if (fake.mode === 'busy') throw new DOMException('Failed to open serial port.', 'NetworkError');
      this.isOpen = true; this.readable = new ReadableStream({ start: c => { this.c = c; } }); this.writable = new WritableStream({ write: u => __tx(hex(u)) }); }
    async close() { if (this.readable.locked || this.writable.locked) throw new TypeError('Cannot close a locked stream'); this.isOpen = false; } }
  const port = new Port(); window.fake = { mode: 'ok', port, rx: h => { if (port.isOpen) port.c.enqueue(Uint8Array.from(h.match(/../g), x => parseInt(x, 16))); },
    lose: () => port.c.error(new DOMException('The device has been lost.', 'NetworkError')) };
  Object.defineProperty(navigator, 'serial', { value: { getPorts: async () => [], addEventListener() {},
    requestPort: async () => { if (fake.mode === 'cancel') throw new DOMException('No port selected by the user.', 'NotFoundError'); return port; } } }); })();`;
await cdp('Runtime.enable'); await cdp('Page.enable'); await cdp('Network.enable');
await cdp('Network.setBlockedURLs', { urls: ['*unpkg.com*'] });          // ESP Web Tools: not under test
await cdp('Runtime.addBinding', { name: '__tx' }); await cdp('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_SERIAL });

// Each test starts with a fresh page, empty browser storage and a fresh mesh that trusts the page's key.
async function fresh({ keep = false } = {}) {
  mesh = new Mesh(t => cdp('Runtime.evaluate', { expression: `fake.rx('${Buffer.from(t).toString('hex')}')` }).catch(() => {}));
  mesh.hashOf = b => b.equals(IMAGE) ? IMAGE_HASH : 'wrong';
  mesh.applyPatch = p => p.equals(PATCH) ? IMAGE : null;
  if (!keep) await cdp('Storage.clearDataForOrigin', { origin: URL_, storageTypes: 'all' });
  await cdp('Page.navigate', { url: 'about:blank' }); await cdp('Page.navigate', { url: URL_ });
  await until(`document.readyState === 'complete' && typeof ctrlKeys !== 'undefined' && !!ctrlKeys && typeof remList === 'function'`);
  const key = await ev('ctrlKeys.pubHex'); for (const n of Object.values(mesh.nodes)) n.key = key;
  await click('mode-remote');
}
async function connect() { await click('rem_connect'); await until(`document.querySelectorAll('.rnode').length === 2`); }
const pick = async id => { await ev(`[...document.querySelectorAll('.rnode')].find(b => b.title === '${id}').click()`); };
const logHas = s => until(`remLog.textContent.includes(${JSON.stringify(s)})`);

// ---- tests ----
const tests = {
  async 'page loads with an icon and a controller key'() {
    await fresh();
    assert.match(await ev(`document.querySelector('link[rel=icon]').href`), /^data:image\/svg\+xml/);
    assert.match(await text('rem_pub'), /^[0-9A-F]{64}$/);
  },
  async 'connecting takes a node out of RNode mode and shows its name'() {
    await fresh(); await click('mode-flash'); await click('provConnectUsb');
    await until(`provName.textContent === 'Bench Node'`); assert.equal(await text('provNode'), GW);
    assert.equal(await ev('name_in.value'), 'Bench Node');
    await ev(`name_in.value = 'Ridge North'; name_set.click()`); await until(`provName.textContent === 'Ridge North'`); assert.equal(mesh.name, 'Ridge North');
    await click('name_clear'); await until(`provName.textContent === 'no name set'`);
    await until(`rf_freq.value === '906.625'`);
  },
  async 'a blank node becomes a companion and still takes its name afterwards'() {
    await fresh(); mesh.kiss = mesh.kissSaved = false; mesh.name = ''; await click('mode-flash'); await ev('setStep(3)');
    await click('provConnectUsb'); await until(`role_txt.textContent.includes('not set up as either')`); await until(`provMsg.textContent.includes('without a name')`);
    await click('role_companion'); await until(`provMsg.className === 'ok' && provMsg.textContent.includes('Set up as a companion')`);
    assert.deepEqual([mesh.kissSaved, mesh.ble, mesh.sleep], [true, true, false]);
    const shown = () => ev(`[card_companion, card_repeater].map(e => getComputedStyle(e.querySelector('.pill')).display !== 'none')`);
    assert.deepEqual(await shown(), [true, false]);
    await ev(`name_in.value = 'Ridge North'; name_set.click()`); await until(`provMsg.textContent === '✓ Name saved: Ridge North'`); assert.equal(mesh.name, 'Ridge North');
    await ev('provDisconnect()'); assert.deepEqual(await shown(), [false, false]);           // RNode mode is still paused in the node...
    await click('provConnectUsb'); await until(`role_txt.textContent.includes('set up as a companion')`, 8000);   // ...and must not be shown as off
    await click('role_repeater'); await until(`provMsg.textContent.includes('Set up as a repeater')`);
    assert.deepEqual([mesh.kissSaved, mesh.ble, mesh.sleep], [false, false, true]); assert.deepEqual(await shown(), [false, true]);
    await click('kiss_on'); await until(`provMsg.textContent.includes('Reticulum mode saved: on')`);
    await ev(`cmd.value = 'kiss auto'; cmdsend.click()`); await sleep(300);                  // typed by hand: the page stays in charge too
    await ev(`name_in.value = 'Two'; name_set.click()`); await until(`provMsg.textContent === '✓ Name saved: Two'`);
    await click('rebootNode'); await until(`provMsg.textContent.includes('restarting')`); assert.equal(mesh.kiss, true, 'RNode mode runs after the restart');
    await until('!provConnected'); await click('provConnectUsb'); await until(`kissSaved === true`, 8000); assert.equal(mesh.kiss, false);
    await ev('markReady()'); await until('!provConnected'); assert.equal(mesh.kiss, true, 'Done leaves the node in RNode mode');
  },
  async 'the release notes are shown, a breaking change in a box of its own'() {
    await fresh(); await until(`!notes.classList.contains('hide')`);
    const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'notes.json'), 'utf8'));
    assert.ok(list.length > 1 && list.every(n => /^\d+\.\d+\.\d+$/.test(n.v) && n.items.length), 'every entry has a version and at least one line');
    assert.equal(await text('notesHead'), 'What is new in ' + list[0].v);
    assert.equal(await ev(`notesNow.children.length`), list[0].items.length);
    assert.equal(await ev(`notesWarn.classList.contains('hide')`), !list[0].warn);
    assert.equal(await ev(`notesOld.querySelectorAll('b').length`), list.length - 1);
    // Text only, and an entry without a warning shows none.
    const asked = dialogs.length;
    await ev(`showNotes([{ v: '9.9.9', items: ['<img src=x onerror=alert(1)>'] }, { v: '9.9.8', warn: 'careful', items: ['x'] }])`);
    assert.equal(await ev(`notesWarn.classList.contains('hide')`), true);
    assert.equal(await ev(`notesNow.querySelector('img')`), null);
    assert.equal(await ev(`notesOld.querySelector('p').textContent`), 'careful');
    assert.equal(dialogs.length, asked);
  },
  async 'a downloaded UF2 has the release in its name'() {
    await fresh();
    const saved = v => ev(`(async () => { const f = window.fetch, c = HTMLAnchorElement.prototype.click; let n;
      window.fetch = async () => new Response(${JSON.stringify(v)}, {status: ${v ? 200 : 404}}); HTMLAnchorElement.prototype.click = function(){ n = [this.download, this.getAttribute('href')]; };
      try { await saveUf2('./fw/', 'rak-4631-nrf52840'); } finally { window.fetch = f; HTMLAnchorElement.prototype.click = c; } return n; })()`);
    assert.deepEqual(await saved('0.18.0-73-g916cf56\n'), ['rak-4631-nrf52840-v0.18.0-73-g916cf56.uf2', './fw/rak-4631-nrf52840.uf2']);
    assert.deepEqual(await saved(''), ['rak-4631-nrf52840.uf2', './fw/rak-4631-nrf52840.uf2']);
  },
  async 'an ESP32-S3 board with firmware without Bluetooth can be set up in both roles'() {
    await fresh(); mesh.hasBle = false; mesh.kiss = mesh.kissSaved = false; await click('mode-flash');
    await ev(`doFlash()`); assert.equal(await ev(`board.value + '|' + step1.classList.contains('hide') + boardMsg.classList.contains('hide')`), '|falsefalse', 'no board chosen: asks for it');
    await ev(`board.value = 'seeed-xiaowio-esp32s3'; doFlash()`); assert.match(await ev(`espBtn.getAttribute('manifest')`), /fw\/seeed-xiaowio-esp32s3\.manifest\.json$/);
    await ev(`board.value = 'lilygo-tlorav21-esp32'; doFlash()`); assert.match(await ev(`espBtn.getAttribute('manifest')`), /fw\/lilygo-tlorav21-esp32\.manifest\.json$/);
    await ev(`board.value = 'why-2025badge-esp32c6'; doFlash()`); assert.match(await ev(`espBtn.getAttribute('manifest')`), /fw\/why-2025badge-esp32c6\.manifest\.json$/);
    assert.equal(await ev(`deckHint.classList.contains('hide')`), true);
    await ev(`board.value = 'lilygo-tdeck-esp32s3'; doFlash()`); assert.match(await ev(`espBtn.getAttribute('manifest')`), /fw\/lilygo-tdeck-esp32s3\.manifest\.json$/); assert.equal(await ev(`deckHint.classList.contains('hide')`), false, 'the T-Deck gets its own note');
    await ev('setStep(3)'); await click('provConnectUsb'); await until(`advstate.textContent.includes('No Bluetooth')`, 8000);
    assert.deepEqual(await ev(`['enable', 'disable', 'newpin', 'setbtn'].map(i => document.getElementById(i).disabled)`), [true, true, true, true]);
    await click('role_companion'); await until(`provMsg.className === 'ok' && provMsg.textContent.includes('Set up as a companion') && provMsg.textContent.includes('over USB')`, 9000);
    assert.deepEqual([mesh.kissSaved, mesh.sleep], [true, false]);
    await click('role_repeater'); await until(`provMsg.textContent.includes('Set up as a repeater')`, 9000); assert.deepEqual([mesh.kissSaved, mesh.sleep], [false, true]);
    // a board with its own messenger has no role to set
    await ev('provDisconnect()'); mesh.board = 'lilygo-tdeck-esp32s3'; await click('provConnectUsb'); await until(`role_txt.textContent.includes('its own messenger')`, 8000);
    assert.equal(await ev(`roles.classList.contains('hide') && role_hint.classList.contains('hide')`), true);
    mesh.board = '';
    await ev('provDisconnect()'); mesh.hasBle = true; await click('provConnectUsb'); await until(`advstate.textContent === 'BLE: off' && !enable.disabled`, 8000);   // another board
    assert.equal(await ev(`roles.classList.contains('hide')`), false, 'the roles are back for another board');
  },
  async 'every set-up action says when it failed'() {
    await fresh(); await click('mode-flash'); await ev('setStep(3)'); const bad = s => until(`provMsg.className === 'bad' && provMsg.textContent.includes(${JSON.stringify(s)})`, 9000);
    await click('role_companion'); await bad('Connect to the node first');
    await click('provConnectUsb'); await until(`provMsg.textContent.includes('Connected to Bench Node')`); await sleep(4200);
    await ev(`name_in.value = ''; name_set.click()`); await bad('Type a name first');
    mesh.silent = true; await ev(`name_in.value = 'X'; name_set.click()`); await bad('did not answer');
    await click('role_repeater'); await bad('stopped at "kiss off"'); assert.equal(await ev('role_repeater.disabled'), false);
    mesh.silent = false; await ev('name_set.click()'); await until(`provMsg.textContent === '✓ Name saved: X'`);
    await ev('fake.lose()'); await until(`provMsg.className === 'warn' && provMsg.textContent.includes('USB port closed')`);
  },
  async 'failed connections say why on the Remote nodes tab'() {
    await fresh();
    await ev(`fake.mode = 'cancel'`); await click('rem_connect'); await until(`rem_conn.textContent.includes('no port chosen')`);
    await ev(`fake.mode = 'busy'`); await click('rem_connect'); await until(`rem_conn.textContent.includes('in use by another program')`);
    await ev(`fake.mode = 'ok'`); mesh.silent = true; await click('rem_connect'); await until(`rem_conn.textContent.includes('no node answers')`);
  },
  async 'remote nodes are listed with distance, signal and details'() {
    await fresh(); await connect(); await until(`remNodes.get('${SOLAR}').read && remNodes.get('${FAR}').read`);
    assert.deepEqual(await rows(), ['Solar Rept / 0558031D… / direct, -71 dBm / 4061 mV (90%) / fw 0.18.0-56-gabc',
                                    'no name set / 73089741… / 2 hops away / 4061 mV (90%) / fw 0.18.0-56-gabc']);
    assert.equal(await text('rem_conn'), 'connected: Bench Node (182EE698…)');
  },
  async 'disconnect and unplug release the port, so it can be opened again'() {
    await fresh(); await connect(); await ev('provDisconnect()'); assert.equal(await ev('fake.port.isOpen'), false);
    await connect(); await ev('fake.lose()'); await until(`rem_conn.textContent.includes('USB port closed') && !fake.port.isOpen`);
    await connect();
  },
  async 'Read from node asks again when the first answer is missing, and fills the forms'() {
    await fresh(); await click('rem_read'); assert.match(await text('rem_read_txt'), /Connect a node first/);
    mesh.nodes[SOLAR].dropStatus = 2; await connect(); await pick(SOLAR);
    assert.match(await ev(`document.querySelector('.rem_who').textContent`), /name not read yet/);
    await click('rem_read'); await until('!remReading && !!remNodes.get(rem_target.value).read', 20000);
    assert.match(await text('rem_info'), /NameSolar Rept.*Battery4061 mV \(90%\).*Running for7 h 30 min.*TX power22 dBm/);
    assert.match(await text('rem_info'), /Low-battery cut-off3250 mV, resume 3550 mV.*Beacon intervalautomatic.*Sleepon/);
    assert.equal(await ev(`rem_cut.value + '/' + rem_res.value`), '3250/3550');   // the node's own, not the defaults
    assert.equal(await ev(`rem_name.value + ' ' + rem_pwr.value`), 'Solar Rept 22');
    assert.equal(await ev(`document.querySelector('.rem_who').textContent`), 'Solar Rept (0558031D…)');
    await fresh({ keep: true }); mesh.nodes[SOLAR].dropStatus = 99; await connect();
    assert.match((await rows())[0], /^Solar Rept/, 'the name is remembered after a reload');
  },
  async 'settings go out signed and are applied'() {
    await fresh(); await connect(); await pick(SOLAR); const n = mesh.nodes[SOLAR], last = () => n.applied.at(-1);
    await ev(`rem_name.value = 'Hill Top'; rem_name_set.click()`); await logHas('applied: name'); assert.equal(n.name, 'Hill Top');
    await until(`document.querySelector('.rem_who').textContent.startsWith('Hill Top')`);
    await ev(`rem_cut.value = 3300; rem_res.value = 3600; rem_lb_set.click()`); await logHas('low-battery cut-off');
    assert.equal(last().key, 6); assert.deepEqual([last().val.readUInt16LE(0), last().val.readUInt16LE(2)], [3300, 3600]);
    await ev(`rem_batt.value = 365; rem_batt_cal.click()`); await logHas('2.5 to 4.5 V');
    await ev(`rem_batt.value = 3.65; rem_batt_cal.click()`); await logHas('battery calibration'); assert.deepEqual([last().key, last().val.readUInt16LE(0)], [11, 3650]);
    await ev(`rem_beacon.value = 60; rem_beacon_set.click()`); await logHas('beacon interval'); assert.deepEqual([last().key, last().val.readUInt16LE(0)], [3, 60]);
    await click('rem_sleep_on'); await logHas('applied: sleep'); assert.deepEqual([last().key, last().val[0]], [5, 1]);
    await ev(`rem_pwr.value = -9; rem_pwr_set.click()`); await logHas('power -9 dBm');        // provisional, then confirmed by the page
    for (let i = 0; i < 40 && last().cmd !== 2; i++) await sleep(50); assert.deepEqual(last(), { cmd: 2, power: -9 });
    await click('rem_reboot'); await logHas('applied: restart'); assert.match(dialogs.at(-1), /Restart Hill Top/);
    assert.equal(n.rejected, 0); assert.equal(mesh.nodes[FAR].applied.length, 0, 'only the selected node is changed');
  },
  async 'a location goes out as its map cell only, by cable and by radio'() {
    await fresh(); await click('mode-flash'); await ev('setStep(3)'); await click('provConnectUsb'); await until(`loc_val.textContent === 'none set'`, 9000);
    await ev(`loc_in.value = 'San Francisco'; loc_set.click()`); await until(`provMsg.className === 'bad' && provMsg.textContent.includes('latitude')`);
    await ev(`loc_in.value = '95, 10'; loc_set.click()`); await sleep(200); assert.equal(mesh.loc, undefined);
    await ev(`loc_in.value = '37.8199, -122.4783'; loc_set.click()`); await until(`provMsg.textContent === '✓ Location saved: cell G22RD5'`); assert.equal(mesh.loc, 'G22RD5');
    assert.match(await ev(`loc_val.querySelector('a').href`), /openstreetmap\.org\/\?mlat=37\.8\d\d&mlon=-122\.4\d\d#/);
    assert.ok(!mesh.lines.some(l => l.includes('122.4')), 'the position itself is never sent');
    await click('loc_off'); await until(`loc_val.textContent === 'none set'`); await ev('provDisconnect()'); await click('mode-remote');
    await connect(); await pick(SOLAR); const n = mesh.nodes[SOLAR];
    await ev(`rem_loc.value = '91, 0'; rem_loc_set.click()`); await logHas('location: Enter latitude'); assert.equal(n.applied.length, 0);
    await ev(`rem_loc.value = '37.8199 -122.4783'; rem_loc_set.click()`); await logHas('applied: location');
    assert.deepEqual([n.applied.at(-1).key, n.applied.at(-1).val.subarray(0, 5).toString('hex')], [10, '8085869400']);
    await click('rem_read'); await until('!remReading && !!remNodes.get(rem_target.value).read', 20000); assert.match(await text('rem_info'), /LocationG22RD5/);
    await click('rem_loc_off'); for (let i = 0; i < 40 && n.cell; i++) await sleep(50); assert.equal(n.cell, '');
  },
  async 'relay, transmit limit and receive gain: on the set-up page'() {
    await fresh(); await click('mode-flash'); await click('provConnectUsb');
    await until(`relay_val.textContent === 'on' && rxb_val.textContent === 'on'`, 9000); assert.equal(await text('duty_val'), 'none');
    await click('relay_off'); await until(`relay_val.textContent === 'off'`); assert.equal(mesh.relay, false);
    await until(`provMsg.textContent.includes('passes on nothing for others')`);
    await ev(`duty_in.value = 25; duty_set.click()`); await until(`duty_val.textContent === '25 % of the time'`); assert.equal(mesh.duty, 25);
    await ev(`duty_in.value = 0; duty_set.click()`); await until(`provMsg.textContent.includes('1 to 100')`); assert.equal(mesh.duty, 25);
    await click('rxb_off'); await until(`rxb_val.textContent === 'off'`); assert.equal(mesh.rxboost, false);
    await click('rxb_def'); await until(`rxb_val.textContent === 'on'`);
    assert.deepEqual(mesh.lines.filter(l => /^(relay|duty|rxboost) /.test(l)), ['relay off', 'duty 25', 'rxboost off', 'rxboost default']);
    // firmware before 0.26.0 does not know the commands: the page says so, and shows no value
    await ev('provDisconnect()'); await until('!provConnected'); mesh.old = true; await click('provConnectUsb');
    await until(`provName.textContent === 'Bench Node'`); await sleep(5200); assert.equal(await text('relay_val'), '—');
    await click('relay_on'); await until(`provMsg.textContent.includes('does not have it yet')`);
    // a radio chip without the boost
    await ev('provDisconnect()'); await until('!provConnected'); mesh.old = false; mesh.noBoost = true; await click('provConnectUsb');
    await until(`rxb_val.textContent === 'this radio has none'`, 9000);
  },
  async 'relay, transmit limit, receive gain and save power: sent signed to a remote node'() {
    await fresh(); mesh.nodes[SOLAR].more = ' relay=0 rxboost=1 duty=25'; await connect(); await pick(SOLAR); const n = mesh.nodes[SOLAR], last = () => n.applied.at(-1);
    await until(`remNodes.get('${SOLAR}').set && remNodes.get('${SOLAR}').set.duty === 25`); assert.equal(await ev('rem_duty.value'), '25');
    assert.match(await text('rem_info'), /Relay\s*off/); assert.match(await text('rem_info'), /Transmit limit\s*25 % of the time/); assert.match(await text('rem_info'), /Receive gain boost\s*on/);
    await click('rem_relay_on'); await logHas('applied: relay'); assert.deepEqual([last().key, last().val[0], last().val[1]], [13, 1, 0]);
    await ev(`rem_duty.value = 50; rem_duty_set.click()`); await logHas('applied: transmit limit'); assert.deepEqual([last().key, last().val[0]], [15, 50]);
    await click('rem_rxb_def'); await logHas('applied: receive gain boost'); assert.deepEqual([last().key, last().val[0]], [14, 2]);
    await ev(`rem_pwr.value = -9; rem_pwr_save.click()`); await logHas('applied: save power'); assert.deepEqual([last().key, last().val.readInt8(0), last().val[1]], [12, -9, 0]);
    const sent = mesh.lines.filter(l => l.startsWith('ctrlsend')).length;
    await ev(`rem_duty.value = 101; rem_duty_set.click()`); await logHas('1 to 100 %'); assert.equal(mesh.lines.filter(l => l.startsWith('ctrlsend')).length, sent);
    // a node on older firmware: the details say it does not report them
    await fresh(); await connect(); await pick(SOLAR);
    await until(`rem_info.textContent.includes('firmware before v0.26.0')`);
  },
  async 'a node is erased only after a question, and older firmware says it cannot'() {
    await fresh(); await click('mode-flash'); await click('provConnectUsb'); await until(`provName.textContent === 'Bench Node'`);
    await ev('window.confirm = () => false'); await click('eraseNode'); await sleep(300);
    assert.ok(!mesh.lines.includes('erase all'), 'not without a yes');
    await ev('window.confirm = () => true'); await click('eraseNode'); await until(`provMsg.textContent.includes('restarts as a new node')`);
    assert.ok(mesh.erased); await until('!provConnected', 4000);
    mesh.old = true; await click('provConnectUsb'); await until('provConnected'); await sleep(600); await click('eraseNode');
    await until(`provMsg.textContent.includes('does not have it yet')`);
  },
  async 'bad values are refused before anything is sent'() {
    await fresh(); await connect(); await pick(SOLAR); const sent = () => mesh.lines.filter(l => l.startsWith('ctrlsend')).length;
    await ev(`rem_cut.value = 2000; rem_lb_set.click(); rem_cut.value = 3300; rem_res.value = 3350; rem_lb_set.click(); rem_beacon.value = 2; rem_beacon_set.click()`);
    await ev(`rem_target.value = '1234'; rem_sleep_on.click()`); await sleep(300); assert.equal(sent(), 0);
  },
  async 'firmware: the image follows the board the node reports'() {
    await fresh(); await connect(); await pick(SOLAR); mesh.nodes[SOLAR].board = 'rak-4631-nrf52840';
    await click('rem_read'); await until('!remReading && !!remNodes.get(rem_target.value).read', 20000);
    assert.match(await text('rem_info'), /BoardRAK WisBlock 4631/); assert.equal(await ev('rem_fw_board.value'), 'rak-4631-nrf52840');
    await ev(`rem_fw_board.value = 'heltec-t114-nrf52840'`); const sent = mesh.lines.filter(l => l.startsWith('ctrlsend')).length;
    await click('rem_fw_start'); await until('!fwRun', 10000); assert.match(await text('rem_fw_txt'), /reports its board as RAK WisBlock 4631/);
    assert.equal(mesh.lines.filter(l => l.startsWith('ctrlsend')).length, sent, 'nothing was sent');
  },
  async 'a node with another key ignores commands'() {
    await fresh(); await connect(); await pick(SOLAR); mesh.nodes[SOLAR].key = '1FCD07EEA78ABE0C56B4DF98B04A428FFDF3A844BA92A0BC853376E882DC65C0';
    await click('rem_sleep_on'); for (let i = 0; i < 40 && !mesh.nodes[SOLAR].rejected; i++) await sleep(50);
    assert.equal(mesh.nodes[SOLAR].rejected, 1); assert.equal(mesh.nodes[SOLAR].applied.length, 0);
  },
  async 'restoring a key backup switches the controller key'() {
    await fresh(); const before = await text('rem_pub');
    const backup = await ev(`JSON.stringify({ controllerKey: JSON.parse(localStorage.getItem('agn-ctrl-key')), controllerCounter: '4000000000' })`);
    await fresh(); assert.notEqual(await text('rem_pub'), before);
    await ev(`(() => { const d = new DataTransfer(); d.items.add(new File([${JSON.stringify(backup)}], 'b.json')); rem_key_file.files = d.files; rem_key_file.dispatchEvent(new Event('change')); })()`);
    await until(`document.getElementById('rem_pub')?.textContent === '${before}'`);
    assert.equal(await ev('ctrlNextCounter()'), 4000000001, 'the counter never goes back');
  },
  async 'firmware: lost chunks are sent again, the image is verified, then installed'() {
    await fresh(); await connect(); await pick(SOLAR); const n = mesh.nodes[SOLAR]; n.dropChunks = new Set([0, 5, 10]);
    await ev(`rem_fw_board.value = 'generic-promicro-nrf52840'`); await click('rem_fw_start'); await until('!fwRun', 30000); assert.match(await text('rem_fw_txt'), /complete and verified/);
    assert.equal(n.fw.hash, IMAGE_HASH); assert.ok(n.fw.image.equals(IMAGE)); assert.equal(n.installed, null, 'not installed unasked');
    await click('rem_fw_install'); await logHas('applied: firmware install'); assert.ok(n.installed.equals(IMAGE));
  },
  async 'firmware: a node on a build the page kept gets the difference file, in order'() {
    await fresh(); const n = mesh.nodes[SOLAR]; n.ver = '0.28.0-3-gabc1234'; n.base = BASE; n.dropChunks = new Set([3, 18]); await connect(); await pick(SOLAR);
    await click('rem_read'); await until('!remReading && !!remNodes.get(rem_target.value).read', 20000);
    await ev(`rem_fw_board.value = 'generic-promicro-nrf52840'`); await click('rem_fw_start'); await until('!fwRun', 30000); assert.match(await text('rem_fw_txt'), /complete and verified/);
    assert.ok(n.fw.patch); assert.equal(n.fw.size, PATCH.length); assert.ok(n.fw.image.equals(IMAGE)); await logHas('difference file ' + PATCH.length + ' bytes');
    const sent = mesh.lines.filter(l => l.startsWith('fwsend')).map(l => +l.split(' ')[2]);
    assert.ok(sent.length < 21 + 16 + 16 + 4, `${sent.length} chunks sent for 21`);   // a lost chunk costs the rest of its round of 16
    await click('rem_fw_install'); await logHas('applied: firmware install'); assert.ok(n.installed.equals(IMAGE));
  },
  async 'firmware: a node that cannot use the difference file gets the whole image'() {
    // made from another image than the node runs
    await fresh(); let n = mesh.nodes[SOLAR]; n.ver = '0.28.0-3-gabc1234'; n.base = 'ffffffffffffffff'; await connect(); await pick(SOLAR);
    await click('rem_read'); await until('!remReading && !!remNodes.get(rem_target.value).read', 20000);
    await ev(`rem_fw_board.value = 'generic-promicro-nrf52840'`); await click('rem_fw_start'); await until('!fwRun', 40000); assert.match(await text('rem_fw_txt'), /complete and verified/);
    await logHas('cannot use the difference file'); assert.ok(!n.fw.patch); assert.ok(n.fw.image.equals(IMAGE));
    // firmware that does not know difference files: it ignores that manifest
    await fresh(); n = mesh.nodes[SOLAR]; n.ver = '0.28.0-3-gabc1234'; n.noPatch = true; await connect(); await pick(SOLAR);
    await click('rem_read'); await until('!remReading && !!remNodes.get(rem_target.value).read', 20000);
    await ev(`rem_fw_board.value = 'generic-promicro-nrf52840'`); await click('rem_fw_start'); await until('!fwRun', 60000); assert.match(await text('rem_fw_txt'), /complete and verified/);
    await logHas('cannot use the difference file'); assert.ok(n.fw.image.equals(IMAGE));
    // a build made by hand: no difference file is asked for
    await fresh(); asked.length = 0; n = mesh.nodes[SOLAR]; n.ver = '0.28.0-dirty'; await connect(); await pick(SOLAR);
    await click('rem_read'); await until('!remReading && !!remNodes.get(rem_target.value).read', 20000);
    await ev(`rem_fw_board.value = 'generic-promicro-nrf52840'`); await click('rem_fw_start'); await until('!fwRun', 30000);
    assert.ok(!n.fw.patch); assert.ok(!asked.some(u => u.includes('/patch/')), 'not even asked for'); assert.ok(!(await text('remLog')).includes('difference file'));
  },
  async 'firmware: a stopped transfer continues where it left off'() {
    await fresh(); await connect(); await pick(SOLAR); const n = mesh.nodes[SOLAR];
    await ev(`rem_fw_board.value = 'generic-promicro-nrf52840'`); await click('rem_fw_start'); for (let i = 0; i < 400 && n.fw.got.size < 3; i++) await sleep(25);
    await click('rem_fw_stop'); await until('!fwRun', 15000); const had = n.fw.got.size; assert.ok(had >= 3 && had < 11, `stopped at ${had}`);
    const from = mesh.lines.length; await click('rem_fw_start'); await until('!fwRun', 30000); assert.equal(n.fw.state, 3);
    assert.equal(new Set(mesh.lines.slice(from).filter(l => l.startsWith('fwsend')).map(l => l.split(' ')[2])).size, 11 - had, 'only the missing chunks');
  },
};

let failed = 0; const only = process.argv[2];
for (const [name, fn] of Object.entries(tests)) {
  if (only && !name.includes(only)) continue;
  errors.length = 0; const t = Date.now();
  try { await fn(); assert.deepEqual(errors, [], 'the page threw an error'); console.log(`ok    ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.stack || e).split('\n').slice(0, 12).join('\n      ')}`);
    console.log('      page log: ' + (await text('remLog').catch(() => '')).replace(/\n/g, '\n                ')); }
}
ws.close(); chrome.kill(); server.close(); console.log(failed ? `${failed} FAILED` : 'all passed'); process.exit(failed ? 1 : 0);
