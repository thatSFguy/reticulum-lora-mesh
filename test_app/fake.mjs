// A made-up mesh as the native side would report it, and the backend the page talks to.
import { fields } from './contract.mjs';
export const GW = '8E'.repeat(16), NEAR = '18'.repeat(16), FAR = '05'.repeat(16), NEW = 'C7'.repeat(16), OLD = 'A3'.repeat(16);

// Every fake object has exactly the fields of its Rust struct, so the tests cannot drift from it.
const like = (file, struct, defaults) => { const f = fields(file, struct);
  const check = o => { const k = Object.keys(o), odd = [...k.filter(x => !f.includes(x)), ...f.filter(x => !k.includes(x))];
    if (odd.length) throw new Error(`fake ${struct} differs from ${file}: ${odd}`); return o; };
  return o => check({ ...defaults, ...o }); };
const now = () => Math.floor(Date.now() / 1000);
export const nbr = like('console.rs', 'Neighbor', { id: '', q_rx: 100, q_tx: 95, rssi: -60, snr: 11, age_s: null });
export const settings = like('console.rs', 'Settings', { lowbatt: [0, 0], beacon_s: 0, sleep: false, relay: null, duty: null, rxboost: null });
export const status = like('console.rs', 'RemoteStatus', { id: '', fw: '0.20.0', up_min: 500, sf: 7, power_dbm: 20, noise_dbm: null, batt_mv: 3900, batt_pct: 70, role: 'repeater', ble: false, name: null, cell: null, settings: null, board: null, nbrs: [] });
export const pending = like('gateway.rs', 'Pending', { what: 'Name', value: 'x', cmd: 7, counter: 1, sent_ts: 0, flooded: true, dbm: null, keep: false, db_row: 1 });
export const outcome = like('gateway.rs', 'Outcome', { what: 'Name', value: 'x', result: 'applied', note: null, ts: 0, confirm_until: null, dbm: null });
export const node = like('gateway.rs', 'NodeView', { id: '', status: null, status_ts: null, noise: null, batt: null, batt_ts: null, asked: 5, answered: 5, missed_in_row: 0, last_asked: null, hops: 1, route: null, is_gateway: false,
  pub_hex: null, verified: true, acl: 'allowed', pending: null, last: null, power_kept: null, power_sent_ts: null, ping: null });
export const hop = like('console.rs', 'PingHop', { id8: '', rssi: -90, snr: 5, blind: false });
export const ping = like('gateway.rs', 'PingView', { sent_ts: 0, state: 'answered', ms: 1840, out: [], back: [], silent: false, route: null, auto: false });
export const pingRow = like('db.rs', 'PingRow', { ts: 0, ms: 1840, out: [], back: [], route: null, auto: false });
export const fw = like('fwup.rs', 'View', { target: NEAR, image: 'RAK4631 (0.20.0)', size: 352000, hash: 'ab', total: 1834, have: 612, phase: 'sending', text: '612 of 1834 chunks', started_ts: 0, rate: 168, eta_s: 1400, patch: false, install: null });
export const step = like('install.rs', 'Step', { name: '', state: 'todo' });
export const note = like('install.rs', 'Note', { ts: 0, text: '' });
const STEPS = ['Install command accepted', 'Restarting and swapping the firmware', 'Back on the air', 'Running the new firmware', 'Trial passed: the node keeps it'];
/// An install with the steps before `at` done and `at` under way (or `bad`)
export const install = (at, o = {}, state = 'now') => like('install.rs', 'View', { sent_ts: now() - 75, steps: STEPS.map((name, i) => step({ name, state: i < at ? 'done' : i > at ? 'todo' : state })),
  title: 'The node is restarting', text: 'Silence is normal now.', mood: 'wait', over: false, trial_until: null, log: [note({ ts: now() - 75, text: 'Install command sent.' })] })(o);
const snapshot = like('gateway.rs', 'Snapshot', { running: true, retrying: null, via: 'USB COM5', gateway: GW, error: null, nodes: {}, removed: {}, asking: null, now: 0, key_pub: '1fcd07ee' + '0'.repeat(56), fw: null });
export const port = like('serial.rs', 'PortInfo', { name: 'COM7', label: 'USB Serial', usb: '239a:8029', serial: null, family: 'nrf52' });
export const ble = like('ble.rs', 'BleNode', { address: 'AA:BB:CC:DD:EE:FF', name: 'RLM-Attic', rssi: -60, paired: true });
export const radio = like('console.rs', 'Radio', { freq_hz: 906625000, bw_hz: 62500, sf: 7, cr: 5, power_dbm: 20, sync: '0x4D', preamble: 16 });
export const info = like('console.rs', 'NodeInfo', { id: NEW, fw: '0.20.0', built: 'Dec 24', board: 'heltec-v3-esp32s3', noise_dbm: null, name: 'Attic', role: 'repeater', neighbors: 1, routes: 3, blocked: [], cell: null, batt_mv: 4000, batt_pct: 80, batt_note: null,
  sleep: false, lowbatt: [3300, 3600], relay: null, duty: null, rxboost: null, radio_restarts: 0, arq_dropped: 0, nbrs: [nbr({ id: GW })], rf: radio(), routes_to: [] });
export const conf = like('settings.rs', 'Settings', { reconnect: true, gateway: null, notify: true, alert_silent: true, silent_min: 30, ask_min: 5, ping_min: 0, alert_batt: true, batt_pct: 20, alert_noise: true, noise_db: 10, background: false, update_check: true, theme: 'system' });
export const alert = like('db.rs', 'Alert', { ts: 0, id: NEAR, kind: 'silent', text: '', over_ts: null });
export const update = like('update.rs', 'Update', { version: '9.9.9', url: 'https://github.com/thatSFguy/reticulum-lora-mesh/releases/tag/app-v9.9.9' });
export const flash = like('flash.rs', 'View', { phase: 'working', text: 'Writing the firmware', pct: 0 });
export const done = like('setup.rs', 'Done', { id: NEW, pin: null, warning: null });
const pt = like('db.rs', 'Point', { ts: 0, v: 0 });
/// A week of a solar node: by day up, by night down, with a day missing
export const graphs = (days = 7) => { const to = now(), step = Math.max(300, days * 360), batt = [], noise = [];
  for (let t = to - days * 86400; t < to; t += step) { const x = (t - to) / 86400; if (x > -3.6 && x < -2.7) continue;
    batt.push(pt({ ts: t, v: 3.85 + 0.2 * Math.sin(x * 6.283) + 0.02 * x })); if (x > -2.5) noise.push(pt({ ts: t, v: x > -0.4 ? -84 : -109 + Math.sin(t) })); }
  return like('db.rs', 'Graphs', { from: to - days * 86400, to, step, batt, noise })({}); };
export const nodeRead = like('serial.rs', 'NodeRead', { port: 'COM7', node: null, raw: 'info…', millis: 900 });

/// The gateway and four others: near and approved, far and unverified, new and unapproved, old
/// firmware and not answering.
export function mesh(over = {}) {
  const t = now(), n = {};
  const add = (id, name, o, s) => { n[id] = node({ id, status: status({ id, name, ...s }), status_ts: t - 40, ...o }); };
  add(GW, 'Desk', { is_gateway: true, hops: 0 }, { settings: settings({ beacon_s: null }), nbrs: [nbr({ id: NEAR }), nbr({ id: NEW, q_tx: null })] });
  add(NEAR, 'Ridge', {}, { settings: settings({ lowbatt: [3400, 3750], beacon_s: 30, sleep: true }), nbrs: [nbr({ id: GW }), nbr({ id: FAR })] });
  add(FAR, 'Solar', { hops: 2, verified: false, acl: 'unverified' }, { nbrs: [nbr({ id: NEAR })] });
  add(NEW, 'Attic', { acl: 'pending' }, { nbrs: [nbr({ id: GW })] });
  add(OLD, 'Barn', { missed_in_row: 3 }, { fw: '0.18.0-75-gd' });
  return snapshot({ nodes: n, now: t, ...over });
}
export const nothing = () => snapshot({ running: false, via: null, gateway: null, key_pub: null, now: now() });

/// Runs in the page before its own scripts. Reading a field the native side does not send throws.
export const BACKEND = `(() => {
  addEventListener('securitypolicyviolation', e => setTimeout(() => { throw new Error('blocked by the page\\'s security rules: ' + e.violatedDirective + ' ' + e.sample + ' ' + e.blockedURI); }));
  const strict = (o, at) => { if (!o || typeof o !== 'object') return o;
    if (Array.isArray(o)) return o.map((x, i) => strict(x, at + '[]'));
    const dict = at.endsWith('.nodes') || at.endsWith('.removed') || at === 'placed' || at === 'mobile', c = {}; for (const k in o) c[k] = strict(o[k], at + '.' + (dict ? '*' : k));
    return dict ? c : new Proxy(c, { get(t, k) { if (typeof k === 'symbol' || k in t || k === 'toJSON' || k === 'then') return t[k]; throw new Error('the page reads ' + at + '.' + k + ', which the app does not send'); } }); };
  const b = window.fake = { conf: null, alerts: [], graphs: null, update: null, done: null, calls: [], snap: null, ports: [], placed: {}, mobile: {}, ble: [], read: null, fail: {}, on: {},
    emit(snap) { b.snap = snap; b.on.gateway({ payload: strict(snap, 'snapshot') }); }, plug(p) { b.ports = p; b.on['ports-changed']({ payload: strict(p, 'port') }); } };
  const answer = { gateway_state: () => strict(b.snap, 'snapshot'), list_ports: () => strict(b.ports, 'port'), placed_list: () => strict(b.placed, 'placed'),
    mobile_list: () => strict(b.mobile, 'mobile'), node_mobile: a => { b.mobile[a.id] = a.mobile; },
    place_node: a => { if (a.lat == null) delete b.placed[a.id]; else b.placed[a.id] = { lat: a.lat, lon: a.lon, ts: 1 }; },
    node_remove: a => { const s = b.snap; if (a.remove) { (b.gone ||= {})[a.id] = s.nodes[a.id]; delete s.nodes[a.id]; if (!a.forget) s.removed[a.id] = 1; } else { s.nodes[a.id] = b.gone[a.id]; delete s.removed[a.id]; } },
    alerts_list: () => strict(b.alerts, 'alert'), alerts_clear: () => { b.alerts = []; return []; }, settings_get: () => strict(b.conf, 'conf'), settings_set: a => { b.conf = a.value; }, update_check: () => strict(b.update, 'update'),
    node_history: () => strict(b.graphs, 'graphs'), node_pings: () => strict(b.pings || [], 'pings'), history_export: () => 'C:\\\\Users\\\\me\\\\Downloads\\\\RLM-history-1.csv', node_setup: () => strict(b.done, 'done'),
    ble_scan: () => strict(b.ble, 'ble'), read_node: a => { const r = b.reads && b.reads[a.port]; if (r === 'fail') throw 'the port does not answer'; return strict(r || b.read, 'read'); }, ble_read_node: () => strict(b.read, 'read'), fw_version: () => b.fwver || '0.20.0', key_import: () => '1fcd07ee' + '0'.repeat(56),
    app_info: () => ({ version: '0.1.0', commit: 'abc', data_dir: 'd', tile_dir: 't' }) };
  Object.assign(b, window.__START || {}); localStorage.setItem('streets', '0');
  window.__TAURI__ = { core: { invoke: (c, a) => new Promise((ok, no) => setTimeout(() => { b.calls.push([c, a || {}]);
      if (b.fail[c]) return no(b.fail[c]); try { ok(answer[c] ? answer[c](a || {}) : null); } catch (e) { no(e); } }, (b.slow || {})[c] || 5)) },
    event: { listen: (n, f) => { b.on[n] = f; } } };
})();`;
