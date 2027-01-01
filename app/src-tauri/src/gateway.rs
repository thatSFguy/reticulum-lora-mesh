//! The gateway: one node held open over USB or Bluetooth, through which the app sees the mesh
//! and, with the controller key, changes settings on nodes.
//!
//! What it sends on its own (none of it changes anything):
//! - `info` and `rf` every minute: the gateway's own state and its routes;
//! - `anndump` and `battdump` every 10 minutes: the node identities the gateway verified from
//!   their signed announces, and the battery each node last broadcast (every ~6 h);
//! - `status <id>`: asks one node over the air for its status reply. Airtime: a small query
//!   flooded through the mesh and a reply of up to ~160 bytes routed back. One question at a
//!   time, at least `GAP` apart, each node at most every `EVERY`, or as
//!   seldom as the operator set. Never a hidden or removed node. Nodes answer at most once per
//!   30 s whoever asks (firmware rule).
//!
//! - `ping <id>`, only when the operator asks for one: a few bytes routed to the node and back,
//!   each hop adding itself. One at a time for a node, none while firmware is being sent.
//!
//! Signed commands go out only when the operator sends one (`send_command`), with one exception:
//! transmit power set from here is runtime-only on the node, which returns to its saved power when
//! it has heard no command for 6 h. While the app runs it repeats such a power every `POWER_KEEP`,
//! and at once when a status shows the node no longer runs at it (it restarted).

use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::console::{self, Ack, BattReport, Event, Local, NodeInfo, PingHop, RemoteStatus, Stream};
use crate::db;
use crate::fwup;
use crate::serial::Conn;

/// Each node is asked for its status at most this often, unless the operator chose otherwise
pub const EVERY: Duration = Duration::from_secs(300);
/// What the operator chose (Settings of this app), in seconds. A status reply costs the node a
/// transmission of about a second, and every repeater on the way one each: asking less saves power.
static ASK_EVERY_S: AtomicU64 = AtomicU64::new(EVERY.as_secs());
pub fn set_ask_every(minutes: u32) {
    ASK_EVERY_S.store(minutes as u64 * 60, Ordering::Relaxed);
}

/// Minutes between two pings to each mobile node, 0 = none (Settings of this app). Each ping is
/// kept with the route the gateway held when it went out, so a drive can be read back: where the
/// route went, and whether anything came back over it.
static PING_EVERY_S: AtomicU64 = AtomicU64::new(0);
pub fn set_ping_every(minutes: u32) {
    PING_EVERY_S.store(minutes as u64 * 60, Ordering::Relaxed);
}
/// The mobile nodes, as the app knows them (`alerts::mobile`)
static FOLLOWED: Mutex<std::collections::BTreeSet<String>> = Mutex::new(std::collections::BTreeSet::new());
pub fn set_followed(ids: &std::collections::BTreeSet<String>) {
    let mut f = FOLLOWED.lock().unwrap();
    if *f != *ids {
        *f = ids.clone();
    }
}
/// A mobile node that is neither routed to nor heard for this long is left alone: without a
/// route a ping goes to every node in reach and is passed on through the whole mesh.
const PING_GONE_S: u64 = 30 * 60;
/// Pings sent by the app itself wait two at a time at most, so one asked for by hand still fits
const AUTO_PINGS_AT_ONCE: usize = 2;

/// The mobile node to ping now, if one is due: the one not pinged for the longest. Never a hidden
/// or removed node, the gateway itself, one whose ping is still out, or one that is gone.
fn next_to_ping(st: &Snapshot, followed: &std::collections::BTreeSet<String>, pinged_at: &BTreeMap<String, Instant>, every: Duration, t: u64) -> Option<String> {
    let waiting = |v: &NodeView| v.ping.as_ref().is_some_and(|p| p.state == "waiting");
    if every.is_zero() || st.nodes.values().filter(|v| waiting(v)).count() >= AUTO_PINGS_AT_ONCE {
        return None;
    }
    let off = |id: &str| st.removed.contains_key(id) || st.forgotten.contains_key(id);
    let heard = |v: &NodeView| v.status_ts.max(v.batt_ts).is_some_and(|h| t < h + PING_GONE_S);
    let due = |id: &String| pinged_at.get(id).map_or(true, |p| p.elapsed() >= every);
    let mut c: Vec<&NodeView> = st
        .nodes
        .values()
        .filter(|v| followed.contains(&v.id) && !v.is_gateway && !off(&v.id) && !waiting(v) && (v.route.is_some() || heard(v)) && due(&v.id))
        .collect();
    c.sort_by_key(|v| pinged_at.get(&v.id).map(|p| std::cmp::Reverse(p.elapsed())));
    c.first().map(|v| v.id.clone())
}

/// The node to ask for its status now, if any is due. First the ones something just changed on,
/// then the one not asked for the longest. Never a hidden or removed node, the gateway itself,
/// or a node there is no route to.
fn next_to_ask(st: &Snapshot, urgent: &mut Vec<String>, asked_at: &BTreeMap<String, Instant>, every: Duration) -> Option<String> {
    let off = |id: &str| st.removed.contains_key(id) || st.forgotten.contains_key(id);
    let gw = st.gateway.clone().unwrap_or_default();
    urgent.retain(|id| !off(id));
    let due = |id: &String| asked_at.get(id).map_or(true, |t| t.elapsed() > every);
    let urgent_pick = urgent.iter().find(|id| **id != gw).cloned();
    urgent_pick.or_else(|| {
        let mut c: Vec<&NodeView> =
            st.nodes.values().filter(|v| !v.is_gateway && v.id != gw && !off(&v.id) && v.hops.is_some() && due(&v.id)).collect();
        c.sort_by_key(|v| asked_at.get(&v.id).map(|t| std::cmp::Reverse(t.elapsed())));
        c.first().map(|v| v.id.clone())
    })
}
/// Between two questions, whoever they go to
pub const GAP: Duration = Duration::from_secs(20);
/// A question not answered within this counts as missed
pub const ANSWER_WITHIN: Duration = Duration::from_secs(30);
/// A command not acknowledged within this is reported as unacknowledged
pub const ACK_WITHIN: u64 = 60;
/// How long a lowered power stays provisional on the node
pub const PROVISIONAL_S: u64 = 60;
/// Repeat a power set from here this often, inside the node's 6 h fallback
pub const POWER_KEEP: u64 = 5 * 3600;
/// How often in a row a kept power is sent again to a node that reports another one, before
/// the app stops keeping it
pub const KEEP_TRIES: u8 = 3;
/// A status this soon after a power went out may be older than it: not taken as "lost"
const KEEP_SETTLE: u64 = 120;
/// The gateway node gives up on a ping after 30 s and says so; past this it has said nothing
pub const PING_WITHIN: u64 = 45;
/// Pings the gateway node waits for at a time (PING_PENDING in the firmware)
const PINGS_AT_ONCE: usize = 4;
/// The name of the install command, in `Pending` and `Outcome`
pub const INSTALL: &str = "Install firmware";
/// The name of the command that saves a node's running power on the node
pub const SAVE_POWER: &str = "Save transmit power";
const INFO_EVERY: Duration = Duration::from_secs(60);
const DUMP_EVERY: Duration = Duration::from_secs(600);
/// Boards with a USB serial chip resume RNode mode 30 s after the host last sent anything
const KEEPALIVE: Duration = Duration::from_secs(10);

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// A signed command waiting for the node's acknowledgement
#[derive(Serialize, Clone, Debug)]
pub struct Pending {
    /// For people: "Name", "Transmit power", …
    pub what: String,
    /// The value as shown: "SolarRidge", "10 dBm", …
    pub value: String,
    pub cmd: u8,
    pub counter: u32,
    pub sent_ts: u64,
    /// The gateway confirmed it flooded the command
    pub flooded: bool,
    /// For POWER and CONFIRM: the dBm sent
    pub dbm: Option<i32>,
    /// Sent by the app to keep a power, not by the operator
    pub keep: bool,
    pub db_row: i64,
}

#[derive(Serialize, Clone, Debug)]
pub struct Outcome {
    pub what: String,
    pub value: String,
    /// "applied", "provisional", "refused", "no answer"
    pub result: String,
    pub note: Option<String>,
    pub ts: u64,
    /// For a provisional power: until when it can be confirmed, and the dBm to confirm
    pub confirm_until: Option<u64>,
    pub dbm: Option<i32>,
}

/// A ping sent to a node from the gateway, and what came of it
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct PingView {
    pub sent_ts: u64,
    /// "waiting", "answered", "no answer"
    pub state: String,
    /// Round trip, ms
    pub ms: Option<u32>,
    /// The nodes that received it on the way out, the target last; then on the way back, the gateway last
    pub out: Vec<PingHop>,
    pub back: Vec<PingHop>,
    /// The gateway node itself printed nothing: it may not know the command
    pub silent: bool,
    /// The gateway's route to the node when the ping went out; None = it had none
    pub route: Option<RouteView>,
    /// Sent by the app itself (mobile nodes), not asked for by hand
    pub auto: bool,
}

/// A route of the gateway: the neighbour it sends through, what the route costs, its radio hops
#[derive(Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
pub struct RouteView {
    pub via: String,
    pub cost: i32,
    pub hops: u32,
}

#[derive(Serialize, Clone, Default, Debug)]
pub struct NodeView {
    pub id: String,
    /// Newest status reply (or, for the gateway, its own `info`)
    pub status: Option<RemoteStatus>,
    /// When that status was heard, unix seconds
    pub status_ts: Option<u64>,
    /// The last time its noise could be measured: unix seconds, dBm
    pub noise: Option<(u64, i32)>,
    /// Newest battery broadcast, and when the gateway got it (its own age is inside)
    pub batt: Option<BattReport>,
    pub batt_ts: Option<u64>,
    /// Status questions asked and answered since the gateway started
    pub asked: u32,
    pub answered: u32,
    /// Answers missed in a row
    pub missed_in_row: u32,
    pub last_asked: Option<u64>,
    /// Radio hops from the gateway, from its routing table
    pub hops: Option<u32>,
    /// The gateway's route to it in its newest `info`; None = no route
    pub route: Option<RouteView>,
    pub is_gateway: bool,
    /// Public key from the node's signed announce, and whether the gateway verified it
    pub pub_hex: Option<String>,
    pub verified: bool,
    /// "allowed", "allowed_id" (approved by id; the gateway cannot verify it), "pending",
    /// "unverified"; "" when no controller key is loaded
    pub acl: String,
    pub pending: Option<Pending>,
    pub last: Option<Outcome>,
    /// Power set from here (kept alive while the app runs) and when it was last sent
    pub power_kept: Option<i32>,
    pub power_sent_ts: Option<u64>,
    /// The newest ping sent to it from here
    pub ping: Option<PingView>,
    /// Times in a row the kept power was sent again because the node reported another one
    #[serde(skip)]
    pub(crate) keep_tries: u8,
    /// A kept power the node took on trial (it was a lowering): confirm it, the node's answer
    /// at that power is the proof the trial asks for
    #[serde(skip)]
    pub(crate) confirm_due: Option<i32>,
}

/// A node that restarted is back at its saved power, and so is one that heard no command for
/// 6 h. When a status shows that, the kept power is due again now, not at the next `POWER_KEEP`.
fn kept_power_lost(v: &mut NodeView, reported: Option<i32>) {
    let (Some(kept), Some(runs)) = (v.power_kept, reported) else { return };
    if runs == kept {
        v.keep_tries = 0;
        return;
    }
    if v.pending.is_some() || v.confirm_due.is_some() || v.power_sent_ts.is_some_and(|t| now() < t + KEEP_SETTLE) {
        return;
    }
    if v.keep_tries >= KEEP_TRIES {
        // it does not take it (or limits it to another value): stop, and say so
        v.power_kept = None;
        v.power_sent_ts = None;
        v.keep_tries = 0;
        v.last = Some(Outcome {
            what: "Transmit power".into(),
            value: format!("{kept} dBm (kept)"),
            result: "refused".into(),
            note: Some(format!("the node runs at {runs} dBm after {KEEP_TRIES} tries to set it again; it is no longer kept from here")),
            ts: now(),
            confirm_until: None,
            dbm: None,
        });
        return;
    }
    v.keep_tries += 1;
    v.power_sent_ts = Some(0); // due at the next check
}

#[derive(Serialize, Clone, Default, Debug)]
pub struct Snapshot {
    pub running: bool,
    /// Why the wanted gateway is not connected, while the app keeps trying; None otherwise
    pub retrying: Option<String>,
    pub via: Option<String>,
    pub gateway: Option<String>,
    pub error: Option<String>,
    pub nodes: BTreeMap<String, NodeView>,
    /// Nodes the operator took off the list, and when: not shown and not asked
    pub removed: BTreeMap<String, u64>,
    /// Nodes the operator removed, and when: off the list until they are heard again
    #[serde(skip)]
    pub(crate) forgotten: BTreeMap<String, u64>,
    /// The node a status question is out to
    pub asking: Option<String>,
    pub now: u64,
    /// Public half of the loaded controller key, if any
    pub key_pub: Option<String>,
    /// A firmware update by radio, while one runs or has just ended
    pub fw: Option<fwup::View>,
}

/// How long nothing brings a removed node back. The gateway's routes to a node that was just
/// switched off last a minute and a half, and its last battery report is older than the removal.
pub const FORGET_QUIET_S: u64 = 900;

/// Whether a node the gateway tells of stays off the list. A hidden one always does. A removed
/// one comes back when it is heard again: `heard` is when (None: only what the gateway remembers).
fn away(st: &mut Snapshot, db: &Arc<Mutex<rusqlite::Connection>>, id: &str, heard: Option<u64>) -> bool {
    if st.removed.contains_key(id) {
        return true;
    }
    let Some(&at) = st.forgotten.get(id) else { return false };
    if heard.is_some_and(|h| h >= at + FORGET_QUIET_S) {
        st.forgotten.remove(id);
        let _ = db::set_forgotten(&db.lock().unwrap(), id, false, 0);
        return false;
    }
    true
}

enum Out {
    Ask(String),
    Line(String),
}

/// Labels a node "allowed" / "pending" / "unverified" (or "" with no key); set by the app
pub type Acl = Arc<dyn Fn(&NodeView) -> String + Send + Sync>;
/// Signs a POWER command to keep a node's power, or (true) the CONFIRM of one the node took on
/// trial: (console line, pending), or None without a key
pub type Keeper = Arc<dyn Fn(&str, i32, bool) -> Option<(String, Pending)> + Send + Sync>;

pub struct Gateway {
    stop: Arc<AtomicBool>,
    pub state: Arc<Mutex<Snapshot>>,
    out: Sender<Out>,
    acl: Acl,
    key_pub: Arc<Mutex<Option<String>>>,
    fw: Fw,
}

/// The firmware transfer, shared by the app and the gateway's loop
pub type Fw = Arc<Mutex<Option<fwup::Transfer>>>;

impl Gateway {
    /// Start sending an image; its signed manifest goes out first, as an ordinary command
    pub fn fw_begin(&self, t: fwup::Transfer, manifest: String, pending: Pending) -> Result<(), String> {
        if self.fw.lock().unwrap().as_ref().is_some_and(|x| x.busy()) {
            return Err("An update is already running".into());
        }
        let id = t.view.target.clone();
        self.send_command(&id, manifest, pending)?;
        self.state.lock().unwrap().fw = Some(t.view.clone());
        *self.fw.lock().unwrap() = Some(t);
        Ok(())
    }
    pub fn fw_stop(&self) {
        if let Some(t) = self.fw.lock().unwrap().as_mut() {
            t.stop();
            self.state.lock().unwrap().fw = Some(t.view.clone());
        }
    }
    /// The target and hash of an image the node holds complete and checked
    pub fn fw_staged(&self) -> Option<(String, [u8; fwup::HASH_BYTES])> {
        let fw = self.fw.lock().unwrap();
        let t = fw.as_ref()?;
        (t.view.phase == "staged").then(|| (t.view.target.clone(), t.hash))
    }
    /// Send the signed install and watch what becomes of it
    pub fn fw_install(&self, id: &str, line: String, pending: Pending) -> Result<(), String> {
        let before = self.state.lock().unwrap().nodes.get(id).and_then(|v| v.status.as_ref()).and_then(|s| s.fw.clone());
        self.send_command(id, line, pending)?;
        if let Some(t) = self.fw.lock().unwrap().as_mut() {
            t.installing(before, now());
            self.state.lock().unwrap().fw = Some(t.view.clone());
        }
        Ok(())
    }
    /// Take a node off the list: it is no longer shown, asked or kept at its power.
    /// `forget`: until it is heard again; otherwise until the operator shows it again.
    pub fn remove_node(&self, id: &str, forget: bool) -> Result<(), String> {
        // before `state`: the loop takes the two locks in this order
        if self.fw.lock().unwrap().as_ref().is_some_and(|t| t.busy() && t.view.target == id) {
            return Err("A firmware update to this node is running".into());
        }
        let mut st = self.state.lock().unwrap();
        if st.gateway.as_deref() == Some(id) {
            return Err("This node is the gateway: stop the gateway first".into());
        }
        if st.nodes.get(id).is_some_and(|v| v.pending.is_some()) {
            return Err("Wait for the node to answer the last command".into());
        }
        st.nodes.remove(id);
        if forget {
            st.forgotten.insert(id.to_string(), now());
        } else {
            st.removed.insert(id.to_string(), now());
        }
        Ok(())
    }
    /// The nodes as this gateway knew them, for the one that takes over: powers set from here stay kept
    pub fn hand_over(&self) -> BTreeMap<String, NodeView> {
        let mut n = self.state.lock().unwrap().nodes.clone();
        for v in n.values_mut() {
            v.is_gateway = false;
            v.pending = None;
        }
        n
    }
    /// Show a removed node again, as the history last knew it
    pub fn restore_node(&self, id: &str, known: Option<NodeView>) {
        let mut st = self.state.lock().unwrap();
        st.forgotten.remove(id);
        if st.removed.remove(id).is_some() {
            st.nodes.insert(id.to_string(), known.unwrap_or_else(|| NodeView { id: id.to_string(), ..Default::default() }));
        }
    }
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }
    /// Send one ping to a node. The answer (or none) lands in its `ping`.
    pub fn ping(&self, id: &str) -> Result<(), String> {
        // before `state`: the loop takes the two locks in this order
        if self.fw.lock().unwrap().as_ref().is_some_and(|t| t.active()) {
            return Err("A firmware image is being sent: the channel is busy until it is done".into());
        }
        {
            let mut st = self.state.lock().unwrap();
            if !st.running {
                return Err("The gateway is not connected".into());
            }
            let waiting = |v: &NodeView| v.ping.as_ref().is_some_and(|p| p.state == "waiting");
            if st.nodes.values().filter(|v| waiting(v)).count() >= PINGS_AT_ONCE {
                return Err("Wait for the earlier pings to end".into());
            }
            let v = st.nodes.get_mut(id).ok_or("The gateway does not know this node")?;
            if v.is_gateway {
                return Err("This node is the gateway".into());
            }
            if waiting(v) {
                return Err("Wait for the answer to the last ping".into());
            }
            v.ping = Some(PingView { sent_ts: now(), state: "waiting".into(), ms: None, out: Vec::new(), back: Vec::new(), silent: false, route: v.route.clone(), auto: false });
        }
        self.out.send(Out::Line(format!("ping {id}"))).map_err(|_| "The gateway stopped".to_string())
    }
    /// Ask this node next, still within the airtime budget
    pub fn ask_now(&self, id: &str) {
        let _ = self.out.send(Out::Ask(id.to_ascii_uppercase()));
    }
    pub fn snapshot(&self) -> Snapshot {
        decorate(self.state.lock().unwrap().clone(), &self.acl, &self.key_pub)
    }
    /// Hand a signed command to the gateway node. `pending` describes it for the acknowledgement.
    pub fn send_command(&self, id: &str, line: String, pending: Pending) -> Result<(), String> {
        {
            let mut st = self.state.lock().unwrap();
            if !st.running {
                return Err("The gateway is not connected".into());
            }
            let v = st.nodes.entry(id.to_string()).or_insert_with(|| NodeView { id: id.to_string(), ..Default::default() });
            if v.pending.is_some() {
                return Err("Wait for the node to answer the last command".into());
            }
            v.pending = Some(pending);
        }
        self.out.send(Out::Line(line)).map_err(|_| "The gateway stopped".to_string())
    }
    /// Whether a node may receive a command now, and why not
    pub fn check(&self, id: &str) -> Result<NodeView, String> {
        let s = self.snapshot();
        if !s.running {
            return Err("The gateway is not connected".into());
        }
        let v = s.nodes.get(id).cloned().ok_or("The gateway does not know this node")?;
        if v.pending.is_some() {
            return Err("Wait for the node to answer the last command".into());
        }
        if v.acl != "allowed" && v.acl != "allowed_id" {
            return Err(match v.acl.as_str() {
                "pending" => "Approve this node first".into(),
                "unverified" => "The gateway has not verified this node's identity: approve it by its id first".into(),
                _ => "Load the controller key first".into(),
            });
        }
        Ok(v)
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        self.stop();
    }
}

fn decorate(mut s: Snapshot, acl: &Acl, key_pub: &Arc<Mutex<Option<String>>>) -> Snapshot {
    s.now = now();
    s.key_pub = key_pub.lock().unwrap().clone();
    for v in s.nodes.values_mut() {
        v.acl = acl(v);
    }
    s
}

/// What the app last knew, from the history: shown until fresh answers arrive.
pub fn from_history(conn: &rusqlite::Connection) -> BTreeMap<String, NodeView> {
    let mut m = BTreeMap::new();
    let removed = db::removed(conn).unwrap_or_default();
    let forgotten = db::forgotten(conn).unwrap_or_default();
    for (ts, _via, s) in db::latest(conn).unwrap_or_default() {
        if removed.contains_key(&s.id) || forgotten.contains_key(&s.id) {
            continue;
        }
        m.insert(s.id.clone(), NodeView { id: s.id.clone(), status_ts: Some(ts), noise: db::last_noise(conn, &s.id), status: Some(s), ..Default::default() });
    }
    m
}

fn local_status(n: &NodeInfo) -> RemoteStatus {
    RemoteStatus {
        id: n.id.clone(),
        fw: n.fw.clone(),
        up_min: None,
        sf: n.rf.as_ref().map(|r| r.sf),
        power_dbm: n.rf.as_ref().map(|r| r.power_dbm),
        batt_mv: n.batt_mv,
        batt_pct: n.batt_pct,
        role: n.role.clone(),
        ble: None,
        name: n.name.clone(),
        cell: n.cell.clone(),
        // `info` gives the cut-off and sleep, not the beacon interval
        settings: (n.lowbatt.is_some() || n.sleep.is_some())
            .then(|| console::Settings { lowbatt: n.lowbatt, beacon_s: None, sleep: n.sleep, relay: n.relay, duty: n.duty, rxboost: n.rxboost }),
        board: n.board.clone(),
        noise_dbm: n.noise_dbm,
        nbrs: n.nbrs.clone(),
    }
}

pub fn start(
    conn: Box<dyn Conn>,
    db: Arc<Mutex<rusqlite::Connection>>,
    known: BTreeMap<String, NodeView>,
    acl: Acl,
    key_pub: Arc<Mutex<Option<String>>>,
    keeper: Keeper,
    on_change: impl Fn(Snapshot) + Send + 'static,
) -> Gateway {
    let stop = Arc::new(AtomicBool::new(false));
    let removed = db::removed(&db.lock().unwrap()).unwrap_or_default();
    let forgotten = db::forgotten(&db.lock().unwrap()).unwrap_or_default();
    let state = Arc::new(Mutex::new(Snapshot { running: true, via: Some(conn.label()), nodes: known, removed, forgotten, ..Default::default() }));
    let (out_tx, out_rx) = channel();
    let fw: Fw = Arc::new(Mutex::new(None));
    let g = Gateway { stop: stop.clone(), state: state.clone(), out: out_tx, acl: acl.clone(), key_pub: key_pub.clone(), fw: fw.clone() };
    let notify = move |s: Snapshot| on_change(decorate(s, &acl, &key_pub));
    std::thread::spawn(move || {
        let mut logged = None;
        let mut told = (0, String::new());
        let r = run(conn, &db, &state, &stop, &out_rx, &keeper, &fw, &mut logged, &mut told, &notify);
        // a transfer ends with its gateway; the node keeps what it has received
        let ended = fw.lock().unwrap().as_mut().map(|t| {
            t.gateway_gone(r.as_ref().err().map(String::as_str));
            t.watch(|i| i.gateway_gone(now()));
            t.view.clone()
        });
        if let Some(v) = &ended {
            log_transfer(&db, v, &mut logged);
            log_install(&db, v, &mut told);
        }
        let mut s = state.lock().unwrap();
        s.fw = ended;
        for v in s.nodes.values_mut() {
            finish(v, &db, "no answer", Some("The connection to the gateway ended before the node answered. Its next status will show whether it was applied.".into()), false);
        }
        s.running = false;
        s.asking = None;
        if let Err(e) = r {
            s.error = Some(e);
        }
        notify(s.clone());
    });
    g
}

/// Keep in the history how a transfer ended and why, once for each end
fn log_transfer(db: &Arc<Mutex<rusqlite::Connection>>, v: &fwup::View, logged: &mut Option<(u64, String)>) {
    let end = (v.started_ts, v.phase.clone());
    if logged.as_ref() == Some(&end) {
        return;
    }
    let c = db.lock().unwrap();
    let what = format!("{} ({} of {} chunks)", v.image, v.have, v.total);
    if let Ok(row) = db::add_command(&c, now(), &v.target, "Firmware transfer", &what, 0) {
        let _ = db::finish_command(&c, row, now(), &format!("{}: {}", v.phase, v.text));
    }
    *logged = Some(end);
}

/// Keep in the history each thing an install came to: the title of every new state
fn log_install(db: &Arc<Mutex<rusqlite::Connection>>, v: &fwup::View, told: &mut (u64, String)) {
    let Some(i) = &v.install else { return };
    let now_at = (i.sent_ts, i.title.clone());
    if *told == now_at {
        return;
    }
    let c = db.lock().unwrap();
    if let Ok(row) = db::add_command(&c, now(), &v.target, "Firmware install", &v.image, 0) {
        let _ = db::finish_command(&c, row, now(), &i.title);
    }
    *told = now_at;
}

/// Collects the reply to `info` + `rf` until the node has been quiet for a moment
struct Capture {
    text: String,
    last: Instant,
    started: Instant,
}

fn run(
    mut conn: Box<dyn Conn>,
    db: &Arc<Mutex<rusqlite::Connection>>,
    state: &Arc<Mutex<Snapshot>>,
    stop: &AtomicBool,
    out_rx: &Receiver<Out>,
    keeper: &Keeper,
    fw: &Fw,
    logged: &mut Option<(u64, String)>,
    told: &mut (u64, String),
    notify: &dyn Fn(Snapshot),
) -> Result<(), String> {
    let mut stream = Stream::default();
    let mut pending = Vec::<u8>::new();
    let mut cap: Option<Capture> = None;
    let mut last_write = Instant::now();
    let mut last_info: Option<Instant> = None;
    let mut last_dump: Option<Instant> = None;
    let mut last_ask: Option<Instant> = None;
    let mut last_keep_check = Instant::now();
    let mut asking: Option<(String, Instant)> = None;
    let mut asked_at: BTreeMap<String, Instant> = BTreeMap::new();
    let mut pinged_at: BTreeMap<String, Instant> = BTreeMap::new();
    let mut urgent: Vec<String> = Vec::new();
    let mut lines_out: Vec<String> = Vec::new();
    let started = Instant::now();

    let send = |conn: &mut Box<dyn Conn>, line: &str, last_write: &mut Instant| -> Result<(), String> {
        conn.write(format!("{line}\r\n").as_bytes())?;
        *last_write = Instant::now();
        Ok(())
    };

    while !stop.load(Ordering::SeqCst) {
        let mut changed = false;
        conn.read(&mut pending, Duration::from_millis(200))?;
        while let Some(i) = pending.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = pending.drain(..=i).collect();
            let line = String::from_utf8_lossy(&line).into_owned();
            if let Some(c) = cap.as_mut() {
                c.text.push_str(&line);
                c.last = Instant::now();
            }
            if let Some(t) = fw.lock().unwrap().as_mut() {
                let install = t.watch(|i| i.line(&line, now()));
                if t.line(&line, Instant::now()) || install {
                    state.lock().unwrap().fw = Some(t.view.clone());
                    changed = true;
                }
            }
            for ev in stream.line(&line) {
                changed |= watch_status(&ev, fw, state);
                changed |= apply(ev, db, state, &mut asking, &mut urgent);
            }
        }
        if pending.is_empty() {
            for ev in stream.flush() {
                changed |= watch_status(&ev, fw, state);
                changed |= apply(ev, db, state, &mut asking, &mut urgent);
            }
        }
        // the gateway's own info is complete
        if cap.as_ref().is_some_and(|c| c.last.elapsed() > Duration::from_millis(1200) || c.started.elapsed() > Duration::from_secs(6)) {
            let c = cap.take().unwrap();
            if let Some(n) = console::parse(&c.text) {
                let ts = now();
                let s = local_status(&n);
                let _ = db::add_status(&db.lock().unwrap(), ts, "local", &s);
                let mut st = state.lock().unwrap();
                st.gateway = Some(n.id.clone());
                // the gateway itself is always shown
                if st.removed.remove(&n.id).is_some() {
                    let _ = db::set_removed(&db.lock().unwrap(), &n.id, false, ts);
                }
                if st.forgotten.remove(&n.id).is_some() {
                    let _ = db::set_forgotten(&db.lock().unwrap(), &n.id, false, ts);
                }
                st.error = None;
                for v in st.nodes.values_mut() {
                    v.route = None;
                }
                for r in &n.routes_to {
                    if r.dst != n.id && !away(&mut st, &db, &r.dst, Some(ts)) {
                        let v = st.nodes.entry(r.dst.clone()).or_insert_with(|| NodeView { id: r.dst.clone(), ..Default::default() });
                        v.hops = Some(r.hops);
                        v.route = Some(RouteView { via: r.via.clone(), cost: r.cost, hops: r.hops });
                    }
                }
                let v = st.nodes.entry(n.id.clone()).or_insert_with(|| NodeView { id: n.id.clone(), ..Default::default() });
                v.is_gateway = true;
                v.hops = Some(0);
                v.noise = db::exact_noise(&s.nbrs).map(|n| (now(), n)).or(v.noise);
                kept_power_lost(v, s.power_dbm);
                v.status = Some(s);
                v.status_ts = Some(ts);
                changed = true;
            }
        }
        while let Ok(o) = out_rx.try_recv() {
            match o {
                Out::Ask(id) => {
                    if !urgent.contains(&id) {
                        urgent.push(id);
                    }
                }
                Out::Line(l) => lines_out.push(l),
            }
        }
        // an install: how its command ended, what silence means, and when to ask the node
        if let Some(t) = fw.lock().unwrap().as_mut() {
            let mut st = state.lock().unwrap();
            let id = t.view.target.clone();
            let ended = st.nodes.get(&id).filter(|v| v.pending.is_none()).and_then(|v| v.last.clone()).filter(|o| o.what == INSTALL);
            let mut ask = false;
            let news = t.watch(|i| {
                if let Some(o) = ended.filter(|o| o.ts >= i.view.sent_ts) {
                    i.answer(&o.result, o.note.as_deref(), o.ts);
                }
                ask = i.tick(now());
            });
            if ask && !urgent.contains(&id) {
                urgent.push(id);
            }
            if news {
                st.fw = Some(t.view.clone());
                changed = true;
            }
            log_install(db, &t.view, told);
        }
        // timeouts: unanswered questions and unacknowledged commands
        if let Some((id, at)) = asking.clone() {
            if at.elapsed() > ANSWER_WITHIN {
                asking = None;
                let mut st = state.lock().unwrap();
                st.asking = None;
                if let Some(v) = st.nodes.get_mut(&id) {
                    v.missed_in_row += 1;
                }
                changed = true;
            }
        }
        {
            let t = now();
            let mut st = state.lock().unwrap();
            for v in st.nodes.values_mut() {
                if let Some(p) = v.ping.as_mut().filter(|p| p.state == "waiting" && t > p.sent_ts + PING_WITHIN) {
                    p.state = "no answer".into();
                    p.silent = true;
                    let _ = db::add_ping(&db.lock().unwrap(), p.sent_ts, &v.id, p);
                    changed = true;
                }
                if v.pending.as_ref().is_some_and(|p| t > p.sent_ts + ACK_WITHIN) {
                    let flooded = v.pending.as_ref().unwrap().flooded;
                    let note = if flooded {
                        "It may still have been applied: its next status will show."
                    } else {
                        "The gateway did not confirm sending it."
                    };
                    finish(v, db, "no answer", Some(note.into()), false);
                    changed = true;
                }
            }
        }
        // a kept power the node took on trial: confirm it inside the trial's 60 s
        let confirms: Vec<(String, i32)> = {
            let st = state.lock().unwrap();
            st.nodes.values().filter(|v| v.pending.is_none()).filter_map(|v| Some((v.id.clone(), v.confirm_due?))).collect()
        };
        for (id, dbm) in confirms {
            let made = keeper(&id, dbm, true);
            let mut st = state.lock().unwrap();
            if let Some(v) = st.nodes.get_mut(&id) {
                v.confirm_due = None; // once: without a key, or unheard, the node goes back and the next status shows it
                if let Some((line, p)) = made {
                    v.pending = Some(p);
                    lines_out.push(line);
                    changed = true;
                }
            }
        }
        // keep powers set from here alive, inside the node's 6 h fallback
        if last_keep_check.elapsed() > Duration::from_secs(60) {
            last_keep_check = Instant::now();
            let due: Vec<(String, i32)> = {
                let st = state.lock().unwrap();
                st.nodes
                    .values()
                    .filter(|v| v.pending.is_none())
                    .filter_map(|v| Some((v.id.clone(), v.power_kept?, v.power_sent_ts?)))
                    .filter(|(_, _, ts)| now() > ts + POWER_KEEP)
                    .map(|(id, d, _)| (id, d))
                    .collect()
            };
            for (id, dbm) in due {
                if let Some((line, p)) = keeper(&id, dbm, false) {
                    let mut st = state.lock().unwrap();
                    if let Some(v) = st.nodes.get_mut(&id) {
                        v.pending = Some(p);
                        v.power_sent_ts = Some(now());
                        lines_out.push(line);
                        changed = true;
                    }
                }
            }
        }
        // while an image goes out, the gateway asks nothing else: the channel is busy enough
        let mut fw_line = None;
        if cap.is_none() && lines_out.is_empty() {
            if let Some(t) = fw.lock().unwrap().as_mut().filter(|t| t.active()) {
                let before = t.view.clone();
                fw_line = Some(t.next_line(Instant::now()));
                if t.view != before {
                    state.lock().unwrap().fw = Some(t.view.clone());
                    changed = true;
                }
            }
        }
        let ended = fw.lock().unwrap().as_ref().filter(|t| !t.active()).map(|t| t.view.clone());
        if let Some(v) = ended {
            log_transfer(db, &v, logged);
        }
        // what to send next; never while capturing `info`
        if cap.is_none() {
            if !lines_out.is_empty() {
                let l = lines_out.remove(0);
                send(&mut conn, &l, &mut last_write)?;
            } else if let Some(l) = fw_line {
                if let Some(l) = l {
                    send(&mut conn, &l, &mut last_write)?;
                }
            } else if last_info.map_or(true, |t| t.elapsed() > INFO_EVERY) {
                send(&mut conn, "info", &mut last_write)?;
                send(&mut conn, "nbrdump", &mut last_write)?;   // how old each neighbour's signal reading is
                send(&mut conn, "rf", &mut last_write)?;
                cap = Some(Capture { text: String::new(), last: Instant::now(), started: Instant::now() });
                last_info = Some(Instant::now());
            } else if last_dump.map_or(true, |t| t.elapsed() > DUMP_EVERY) {
                send(&mut conn, "anndump", &mut last_write)?;
                send(&mut conn, "battdump", &mut last_write)?;
                last_dump = Some(Instant::now());
            } else if asking.is_none() && started.elapsed() > Duration::from_secs(8) && last_ask.map_or(true, |t| t.elapsed() > GAP) {
                let every = Duration::from_secs(ASK_EVERY_S.load(Ordering::Relaxed));
                let pick = next_to_ask(&state.lock().unwrap(), &mut urgent, &asked_at, every);
                if let Some(id) = pick {
                    urgent.retain(|u| *u != id);
                    send(&mut conn, &format!("status {id}"), &mut last_write)?;
                    asked_at.insert(id.clone(), Instant::now());
                    last_ask = Some(Instant::now());
                    asking = Some((id.clone(), Instant::now()));
                    let mut st = state.lock().unwrap();
                    st.asking = Some(id.clone());
                    let v = st.nodes.entry(id.clone()).or_insert_with(|| NodeView { id: id.clone(), ..Default::default() });
                    v.asked += 1;
                    v.last_asked = Some(now());
                    changed = true;
                }
            }
            // the mobile nodes: a ping each, with the route it went out on
            if cap.is_none() && started.elapsed() > Duration::from_secs(8) && !fw.lock().unwrap().as_ref().is_some_and(|t| t.active()) {
                let every = Duration::from_secs(PING_EVERY_S.load(Ordering::Relaxed));
                let pick = next_to_ping(&state.lock().unwrap(), &FOLLOWED.lock().unwrap(), &pinged_at, every, now());
                if let Some(id) = pick {
                    send(&mut conn, &format!("ping {id}"), &mut last_write)?;
                    pinged_at.insert(id.clone(), Instant::now());
                    let mut st = state.lock().unwrap();
                    if let Some(v) = st.nodes.get_mut(&id) {
                        v.ping = Some(PingView { sent_ts: now(), state: "waiting".into(), ms: None, out: Vec::new(), back: Vec::new(), silent: false, route: v.route.clone(), auto: true });
                    }
                    changed = true;
                }
            }
            if last_write.elapsed() > KEEPALIVE {
                send(&mut conn, "", &mut last_write)?;
            }
        }
        if changed {
            notify(state.lock().unwrap().clone());
        }
    }
    Ok(())
}

/// Hand a status reply to the install watch of that node
fn watch_status(ev: &Event, fw: &Fw, state: &Arc<Mutex<Snapshot>>) -> bool {
    let Event::Status(s) = ev else { return false };
    let mut fw = fw.lock().unwrap();
    let Some(t) = fw.as_mut().filter(|t| t.view.target == s.id) else { return false };
    let news = t.watch(|i| i.status(s.fw.as_deref(), s.up_min, now()));
    if news {
        state.lock().unwrap().fw = Some(t.view.clone());
    }
    news
}

/// Close a node's pending command with its result
fn finish(v: &mut NodeView, db: &Arc<Mutex<rusqlite::Connection>>, result: &str, note: Option<String>, provisional: bool) {
    let Some(p) = v.pending.take() else { return };
    let t = now();
    let shown = if provisional { "provisional" } else { result };
    let _ = db::finish_command(&db.lock().unwrap(), p.db_row, t, shown);
    // a provisional power is not kept: the node drops it after 60 s unless it is confirmed
    if result == "applied" && !provisional && (p.cmd == crate::sign::CMD_POWER || p.cmd == crate::sign::CMD_CONFIRM) {
        v.power_kept = p.dbm;
        v.power_sent_ts = Some(t);
    }
    // saved on the node: it starts with this power, so there is nothing left to keep from here
    if result == "applied" && p.what == SAVE_POWER {
        v.power_kept = None;
        v.power_sent_ts = None;
    }
    if p.keep && result == "applied" {
        // sent again after a restart, it was a lowering: the node runs it on trial. Its answer
        // came in at that power, which is what the trial is there to show, and the operator
        // kept this value before.
        if provisional && p.cmd == crate::sign::CMD_POWER {
            v.confirm_due = p.dbm;
        }
        return; // a routine keep-alive: leave the operator's last outcome on show
    }
    v.last = Some(Outcome {
        what: p.what,
        value: p.value,
        result: shown.into(),
        note,
        ts: t,
        confirm_until: provisional.then_some(t + PROVISIONAL_S),
        dbm: p.dbm,
    });
}

/// Record one event; true when the view changed
fn apply(
    ev: Event,
    db: &Arc<Mutex<rusqlite::Connection>>,
    state: &Arc<Mutex<Snapshot>>,
    asking: &mut Option<(String, Instant)>,
    urgent: &mut Vec<String>,
) -> bool {
    let ts = now();
    let mut st = state.lock().unwrap();
    let gw = st.gateway.clone();
    // the oldest command the gateway has not yet confirmed sending
    let unflooded = |st: &Snapshot| {
        st.nodes
            .values()
            .filter(|v| v.pending.as_ref().is_some_and(|p| !p.flooded))
            .min_by_key(|v| v.pending.as_ref().map(|p| p.sent_ts))
            .map(|v| v.id.clone())
    };
    match ev {
        Event::Ping(p) => {
            let Some(w) = st.nodes.get_mut(&p.id).and_then(|v| v.ping.as_mut()).filter(|w| w.state == "waiting") else { return false };
            w.state = if p.ms.is_some() { "answered" } else { "no answer" }.into();
            w.ms = p.ms;
            w.out = p.out;
            w.back = p.back;
            let _ = db::add_ping(&db.lock().unwrap(), w.sent_ts, &p.id, w);
            true
        }
        Event::Status(s) => {
            let _ = db::add_status(&db.lock().unwrap(), ts, "air", &s);
            if asking.as_ref().is_some_and(|(id, _)| *id == s.id) {
                *asking = None;
                st.asking = None;
            }
            if away(&mut st, db, &s.id, Some(ts)) {
                return true;
            }
            let v = st.nodes.entry(s.id.clone()).or_insert_with(|| NodeView { id: s.id.clone(), ..Default::default() });
            v.answered += 1;
            v.missed_in_row = 0;
            v.noise = db::exact_noise(&s.nbrs).map(|n| (now(), n)).or(v.noise);
            kept_power_lost(v, s.power_dbm);
            v.status = Some(s);
            v.status_ts = Some(ts);
            true
        }
        Event::Batt(b) => {
            let _ = db::add_batt(&db.lock().unwrap(), ts, &b);
            if away(&mut st, db, &b.id, Some(ts.saturating_sub(b.age_s as u64))) {
                return false;
            }
            let v = st.nodes.entry(b.id.clone()).or_insert_with(|| NodeView { id: b.id.clone(), ..Default::default() });
            v.batt = Some(b);
            v.batt_ts = Some(ts);
            true
        }
        Event::Ann(a) => {
            if away(&mut st, db, &a.id, None) {
                return false;
            }
            let v = st.nodes.entry(a.id.clone()).or_insert_with(|| NodeView { id: a.id.clone(), ..Default::default() });
            let changed = v.verified != a.ok || (a.pub_hex.is_some() && v.pub_hex != a.pub_hex);
            v.verified = a.ok;
            if a.pub_hex.is_some() {
                v.pub_hex = a.pub_hex;
            }
            changed
        }
        Event::Ack(Ack { id, cmd, applied, provisional, counter }) => {
            let Some(v) = st.nodes.get_mut(&id) else { return false };
            if !v.pending.as_ref().is_some_and(|p| p.counter == counter && p.cmd == cmd) {
                return false;
            }
            let note = (cmd == crate::sign::CMD_POWER || cmd == crate::sign::CMD_CONFIRM).then(|| format!("now {applied} dBm"));
            let installs = v.pending.as_ref().is_some_and(|p| p.what == INSTALL);
            finish(v, db, "applied", note, provisional);
            // (after an install the node is about to restart: `install.rs` says when to ask)
            if !installs && !urgent.contains(&id) {
                urgent.push(id); // fresh status, so the view shows the change
            }
            true
        }
        Event::Flooded => {
            let Some(id) = unflooded(&st) else { return false };
            if let Some(p) = st.nodes.get_mut(&id).and_then(|v| v.pending.as_mut()) {
                p.flooded = true;
            }
            true
        }
        Event::Local(l) => {
            // the gateway refused a command before sending it, or applied one meant for itself
            let target = match l {
                Local::Refused(_) => unflooded(&st),
                Local::Applied { .. } => gw,
            };
            let Some(v) = target.and_then(|id| st.nodes.get_mut(&id)) else { return false };
            let Some(p) = v.pending.as_ref() else { return false };
            match l {
                Local::Refused(why) => finish(v, db, "refused", Some(why), false),
                Local::Applied { provisional, counter } => {
                    if counter.is_some_and(|c| p.counter != c) {
                        return false;
                    }
                    finish(v, db, "applied", None, provisional);
                }
            }
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GW: &str = "8EBA9EF8D87A32D1F4A27317836EB604";
    const NODE: &str = "3B48E8AD5DA138D6DCB1038046AAA9F5";

    /// A gateway whose node accepts everything and restarts at once
    struct Fake {
        out: Vec<u8>,
        sent: Arc<Mutex<Vec<String>>>,
    }
    impl Conn for Fake {
        fn write(&mut self, bytes: &[u8]) -> Result<(), String> {
            let line = String::from_utf8_lossy(bytes).trim().to_string();
            if line.starts_with("fwquery") {
                self.out.extend(format!("[fwx] {NODE} state=3 have=11/11 missing=\r\n").bytes());
            } else if line == "INSTALL" {
                self.out.extend(format!("[ctrl] ack {NODE} cmd=7 applied=1 provisional=0 counter=9\r\n").bytes());
                self.out.extend(format!("[RX] beacon  src={NODE} seq=1 up=0s  rssi=-45.0 dBm  snr=12.0 dB\r\n").bytes());
            }
            self.sent.lock().unwrap().push(line);
            Ok(())
        }
        fn read(&mut self, out: &mut Vec<u8>, _: Duration) -> Result<(), String> {
            std::thread::sleep(Duration::from_millis(5));
            out.append(&mut self.out);
            Ok(())
        }
        fn label(&self) -> String {
            "test".into()
        }
    }

    fn wait(g: &Gateway, what: &str, f: impl Fn(&fwup::View) -> bool) -> fwup::View {
        for _ in 0..1000 {
            if let Some(v) = g.snapshot().fw.filter(|v| f(v)) {
                return v;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("timed out: {what}: {:?}", g.snapshot().fw)
    }

    /// The gateway node's `[ping]` line ends the ping that waits on that node, and is kept
    #[test]
    fn a_ping_result_lands_on_the_node_and_in_the_history() {
        let db = Arc::new(Mutex::new(db::open(std::path::Path::new(":memory:")).unwrap()));
        let state = Arc::new(Mutex::new(Snapshot { running: true, ..Default::default() }));
        let waiting = || PingView { sent_ts: 100, state: "waiting".into(), ms: None, out: vec![], back: vec![], silent: false, route: Some(RouteView { via: GW.into(), cost: 300, hops: 2 }), auto: true };
        state.lock().unwrap().nodes.insert(NODE.into(), NodeView { id: NODE.into(), ping: Some(waiting()), ..Default::default() });
        let hop = |id8: &str, rssi, blind| PingHop { id8: id8.into(), rssi, snr: 4, blind };
        let answer = console::Ping { id: NODE.into(), seq: 3, ms: Some(1840), out: vec![hop("E30BAA52", -97, true), hop("3B48E8AD", -71, false)], back: vec![hop("8EBA9EF8", -60, false)] };
        let (mut asking, mut urgent) = (None, Vec::new());
        // one for a node nothing was sent to changes nothing
        assert!(!apply(Event::Ping(console::Ping { id: GW.into(), ..answer.clone() }), &db, &state, &mut asking, &mut urgent));
        assert!(apply(Event::Ping(answer.clone()), &db, &state, &mut asking, &mut urgent));
        let got = state.lock().unwrap().nodes[NODE].ping.clone().unwrap();
        assert_eq!((got.state.as_str(), got.ms, got.out.len(), got.back.len()), ("answered", Some(1840), 2, 1));
        // the same line again (nothing waits any more) is not counted twice
        assert!(!apply(Event::Ping(answer), &db, &state, &mut asking, &mut urgent));
        state.lock().unwrap().nodes.get_mut(NODE).unwrap().ping = Some(PingView { sent_ts: 200, ..waiting() });
        assert!(apply(Event::Ping(console::Ping { id: NODE.into(), seq: 4, ms: None, out: vec![], back: vec![] }), &db, &state, &mut asking, &mut urgent));
        assert_eq!(state.lock().unwrap().nodes[NODE].ping.as_ref().unwrap().state, "no answer");
        let kept = db::pings(&db.lock().unwrap(), NODE, 10).unwrap();
        assert!(kept.iter().all(|r| r.auto && r.route == Some(RouteView { via: GW.into(), cost: 300, hops: 2 })), "kept with the route it went out on");
        assert_eq!(kept.len(), 2);
        assert_eq!((kept[0].ts, kept[0].ms), (200, None), "newest first");
        assert_eq!((kept[1].ts, kept[1].ms, kept[1].out[0].clone(), kept[1].back.len()), (100, Some(1840), hop("E30BAA52", -97, true), 1));
    }

    /// One ping at a time for a node, none to the gateway itself or to a node it does not know
    #[test]
    fn a_ping_is_refused_when_it_cannot_be_sent() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let db = Arc::new(Mutex::new(db::open(std::path::Path::new(":memory:")).unwrap()));
        let mut known = BTreeMap::new();
        known.insert(NODE.to_string(), NodeView { id: NODE.into(), ..Default::default() });
        known.insert(GW.to_string(), NodeView { id: GW.into(), is_gateway: true, ..Default::default() });
        let g = start(Box::new(Fake { out: Vec::new(), sent: sent.clone() }), db, known, Arc::new(|_| String::new()), Arc::new(Mutex::new(None)), Arc::new(|_, _, _| None), |_| {});
        assert!(g.ping("00000000000000000000000000000001").is_err());
        assert!(g.ping(GW).is_err());
        g.ping(NODE).unwrap();
        assert_eq!(g.ping(NODE).unwrap_err(), "Wait for the answer to the last ping");
        for _ in 0..300 {
            if sent.lock().unwrap().iter().any(|l| *l == format!("ping {NODE}")) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("the ping did not go out: {:?}", sent.lock().unwrap());
    }

    /// A power saved on the node is no longer kept from here; any other setting leaves it kept
    #[test]
    fn a_saved_power_is_not_kept_any_more() {
        let db = Arc::new(Mutex::new(db::open(std::path::Path::new(":memory:")).unwrap()));
        let p = |what: &str| Pending { what: what.into(), value: "20 dBm".into(), cmd: crate::sign::CMD_SET, counter: 1, sent_ts: now(), flooded: true, dbm: None, keep: false, db_row: 0 };
        let mut v = NodeView { id: NODE.into(), power_kept: Some(20), power_sent_ts: Some(9), pending: Some(p("Name")), ..Default::default() };
        finish(&mut v, &db, "applied", None, false);
        assert_eq!(v.power_kept, Some(20));
        v.pending = Some(p(SAVE_POWER));
        finish(&mut v, &db, "no answer", None, false);
        assert_eq!(v.power_kept, Some(20), "an older node did not answer: keep on keeping it");
        v.pending = Some(p(SAVE_POWER));
        finish(&mut v, &db, "applied", None, false);
        assert_eq!((v.power_kept, v.power_sent_ts), (None, None));
        assert_eq!(v.last.unwrap().what, SAVE_POWER);
    }

    /// A node that restarted reports its saved power: the kept one is due again at once, is
    /// confirmed when the node takes it on trial, and is given up after `KEEP_TRIES`
    #[test]
    fn a_kept_power_is_sent_again_when_the_node_lost_it() {
        let db = Arc::new(Mutex::new(db::open(std::path::Path::new(":memory:")).unwrap()));
        let old = now() - 3600;
        let mut v = NodeView { id: NODE.into(), power_kept: Some(10), power_sent_ts: Some(old), ..Default::default() };
        kept_power_lost(&mut v, Some(10));
        assert_eq!(v.power_sent_ts, Some(old), "it runs at the kept power: nothing to do");
        kept_power_lost(&mut v, None);
        assert_eq!(v.power_sent_ts, Some(old), "a status without a power says nothing");
        kept_power_lost(&mut v, Some(22));
        assert_eq!((v.power_sent_ts, v.keep_tries), (Some(0), 1), "due now");
        // the POWER goes out; a status from before it must not count as a second loss
        v.power_sent_ts = Some(now());
        kept_power_lost(&mut v, Some(22));
        assert_eq!(v.keep_tries, 1);
        // the node lowers on trial: the app confirms, and does not show the trial to the operator
        v.pending = Some(Pending { what: "Transmit power".into(), value: "10 dBm (kept)".into(), cmd: crate::sign::CMD_POWER, counter: 1, sent_ts: now(), flooded: true, dbm: Some(10), keep: true, db_row: 0 });
        kept_power_lost(&mut v, Some(22));
        assert_eq!(v.keep_tries, 1, "not while a command is out");
        finish(&mut v, &db, "applied", None, true);
        assert_eq!((v.confirm_due, v.power_kept, v.last.is_none()), (Some(10), Some(10), true));
        // the CONFIRM is answered: kept again, and the next status agrees
        v.confirm_due = None;
        v.pending = Some(Pending { what: "Transmit power".into(), value: "10 dBm (kept)".into(), cmd: crate::sign::CMD_CONFIRM, counter: 2, sent_ts: now(), flooded: true, dbm: Some(10), keep: true, db_row: 0 });
        finish(&mut v, &db, "applied", None, false);
        assert_eq!(v.power_kept, Some(10));
        v.power_sent_ts = Some(old);
        kept_power_lost(&mut v, Some(10));
        assert_eq!(v.keep_tries, 0);
        // a node that never takes it: three tries, then the app stops and says so
        for n in 1..=KEEP_TRIES {
            kept_power_lost(&mut v, Some(22));
            assert_eq!((v.keep_tries, v.power_sent_ts), (n, Some(0)));
            v.power_sent_ts = Some(old);
        }
        kept_power_lost(&mut v, Some(22));
        assert_eq!((v.power_kept, v.power_sent_ts), (None, None));
        let o = v.last.unwrap();
        assert_eq!(o.result, "refused");
        assert!(o.note.unwrap().contains("22 dBm"));
    }

    /// A node removed for good is gone until it is heard again, and what the gateway still
    /// remembers of it does not count
    #[test]
    fn a_forgotten_node_comes_back_when_heard_again() {
        let c = db::open(std::path::Path::new(":memory:")).unwrap();
        db::add_status(&c, 100, "air", &RemoteStatus { id: NODE.into(), ..Default::default() }).unwrap();
        let known = from_history(&c);
        let db = Arc::new(Mutex::new(c));
        let g = start(Box::new(Fake { out: vec![], sent: Default::default() }), db.clone(), known, Arc::new(|_| String::new()), Default::default(), Arc::new(|_, _, _| None), |_| {});
        g.remove_node(NODE, true).unwrap();
        db::set_forgotten(&db.lock().unwrap(), NODE, true, now()).unwrap();
        assert!(!g.snapshot().nodes.contains_key(NODE) && g.snapshot().removed.is_empty(), "not among the hidden ones");
        assert!(!from_history(&db.lock().unwrap()).contains_key(NODE), "nor back at the next start");
        let ev = |e| apply(e, &db, &g.state, &mut None, &mut Vec::new());
        // just removed: a reply on its way, an old battery report, the announce the gateway keeps
        ev(Event::Status(RemoteStatus { id: NODE.into(), ..Default::default() }));
        ev(Event::Batt(BattReport { id: NODE.into(), mv: Some(3900), pct: Some(70), age_s: 5 }));
        assert!(!g.snapshot().nodes.contains_key(NODE));
        // later: the gateway's memory still does not count, a battery report from before neither
        g.state.lock().unwrap().forgotten.insert(NODE.into(), now() - FORGET_QUIET_S - 60);
        ev(Event::Ann(console::Ann { id: NODE.into(), ok: true, pub_hex: None }));
        ev(Event::Batt(BattReport { id: NODE.into(), mv: Some(3900), pct: Some(70), age_s: 3600 }));
        assert!(!g.snapshot().nodes.contains_key(NODE));
        // heard itself: back, and no longer marked
        ev(Event::Batt(BattReport { id: NODE.into(), mv: Some(3900), pct: Some(70), age_s: 5 }));
        assert!(g.snapshot().nodes.contains_key(NODE));
        assert!(db::forgotten(&db.lock().unwrap()).unwrap().is_empty());
        g.stop();
    }

    /// A hidden or removed node is never asked for its status, though the gateway routes to it
    /// and something marked it as urgent; the others are asked only when their time has come.
    #[test]
    fn hidden_nodes_are_not_asked() {
        let node = |id: &str| NodeView { id: id.into(), hops: Some(1), ..Default::default() };
        let mut st = Snapshot { gateway: Some(GW.into()), ..Default::default() };
        for id in ["A", "B", "C", GW] {
            st.nodes.insert(id.into(), node(id));
        }
        st.removed.insert("A".into(), 1);
        st.forgotten.insert("B".into(), 1);
        let mut urgent = vec!["A".to_string(), "B".to_string()];
        let mut asked = BTreeMap::new();
        assert_eq!(next_to_ask(&st, &mut urgent, &asked, EVERY).as_deref(), Some("C"));
        assert!(urgent.is_empty());
        asked.insert("C".to_string(), Instant::now());
        assert_eq!(next_to_ask(&st, &mut urgent, &asked, EVERY), None, "C is not due, A and B are off the list");
        assert_eq!(next_to_ask(&st, &mut urgent, &asked, Duration::ZERO).as_deref(), Some("C"));
        st.removed.clear();
        assert_eq!(next_to_ask(&st, &mut urgent, &asked, EVERY).as_deref(), Some("A"), "shown again: asked again");
    }

    /// Only mobile nodes are pinged by the app itself, each when due, and none that is hidden,
    /// still waiting, or gone from both the routes and the air
    #[test]
    fn mobile_nodes_are_pinged_and_no_others() {
        use std::collections::BTreeSet;
        let route = || Some(RouteView { via: "C".into(), cost: 300, hops: 2 });
        let mut st = Snapshot { gateway: Some(GW.into()), ..Default::default() };
        for id in ["A", "B", "C", GW] {
            st.nodes.insert(id.into(), NodeView { id: id.into(), route: route(), is_gateway: id == GW, ..Default::default() });
        }
        let followed: BTreeSet<String> = ["A", "B", GW].iter().map(|s| s.to_string()).collect();
        let min = Duration::from_secs(60);
        let mut at = BTreeMap::new();
        assert_eq!(next_to_ping(&st, &followed, &at, Duration::ZERO, 1000), None, "switched off in the settings");
        assert_eq!(next_to_ping(&st, &BTreeSet::new(), &at, min, 1000), None, "no mobile node");
        assert_eq!(next_to_ping(&st, &followed, &at, min, 1000).as_deref(), Some("A"));
        at.insert("A".to_string(), Instant::now());
        assert_eq!(next_to_ping(&st, &followed, &at, min, 1000).as_deref(), Some("B"), "A is not due; C is not mobile");
        st.removed.insert("B".into(), 1);
        assert_eq!(next_to_ping(&st, &followed, &at, min, 1000), None, "B is hidden, the gateway is never pinged");
        st.removed.clear();
        // no route and not heard for half an hour: left alone; heard lately, or routed to: pinged
        st.nodes.get_mut("B").unwrap().route = None;
        assert_eq!(next_to_ping(&st, &followed, &at, min, 10_000), None);
        st.nodes.get_mut("B").unwrap().batt_ts = Some(10_000 - PING_GONE_S + 1);
        assert_eq!(next_to_ping(&st, &followed, &at, min, 10_000).as_deref(), Some("B"));
        st.nodes.get_mut("B").unwrap().batt_ts = Some(10_000 - PING_GONE_S);
        assert_eq!(next_to_ping(&st, &followed, &at, min, 10_000), None);
        st.nodes.get_mut("B").unwrap().route = route();
        // its ping is still out: not another one; two out: nobody
        let out = |auto| Some(PingView { sent_ts: 1, state: "waiting".into(), ms: None, out: vec![], back: vec![], silent: false, route: None, auto });
        st.nodes.get_mut("B").unwrap().ping = out(true);
        assert_eq!(next_to_ping(&st, &followed, &at, min, 1000), None);
        at.clear();
        assert_eq!(next_to_ping(&st, &followed, &at, min, 1000).as_deref(), Some("A"));
        st.nodes.get_mut("C").unwrap().ping = out(false);
        assert_eq!(next_to_ping(&st, &followed, &at, min, 1000), None, "room is left for a ping asked for by hand");
    }

    /// A removed node stays away though the gateway still routes to it, and comes back when asked for
    #[test]
    fn a_removed_node_stays_removed() {
        let c = db::open(std::path::Path::new(":memory:")).unwrap();
        for id in [NODE, GW] {
            db::add_status(&c, 100, "air", &RemoteStatus { id: id.into(), ..Default::default() }).unwrap();
        }
        assert_eq!(from_history(&c).len(), 2);
        db::set_removed(&c, NODE, true, 200).unwrap();
        assert!(!from_history(&c).contains_key(NODE));
        let known = from_history(&c);
        let db = Arc::new(Mutex::new(c));
        let g = start(Box::new(Fake { out: vec![], sent: Default::default() }), db.clone(), known, Arc::new(|_| String::new()), Default::default(), Arc::new(|_, _, _| None), |_| {});
        assert!(g.snapshot().removed.contains_key(NODE), "remembered from the last time");
        let ev = |e| apply(e, &db, &g.state, &mut None, &mut Vec::new());
        ev(Event::Batt(BattReport { id: NODE.into(), mv: Some(3900), pct: Some(70), age_s: 1 }));
        ev(Event::Status(RemoteStatus { id: NODE.into(), ..Default::default() }));
        assert!(!g.snapshot().nodes.contains_key(NODE));
        db::set_removed(&db.lock().unwrap(), NODE, false, 0).unwrap();
        let v = from_history(&db.lock().unwrap()).remove(NODE);
        g.restore_node(NODE, v);
        assert!(g.snapshot().nodes[NODE].status.is_some());
        g.remove_node(NODE, false).unwrap();
        assert!(!g.snapshot().nodes.contains_key(NODE));
        g.stop();
    }

    /// When the connection ends, a waiting command is closed, and a kept power passes on
    #[test]
    fn a_lost_connection_leaves_nothing_hanging() {
        struct Gone;
        impl Conn for Gone {
            fn write(&mut self, _: &[u8]) -> Result<(), String> {
                Ok(())
            }
            fn read(&mut self, _: &mut Vec<u8>, _: Duration) -> Result<(), String> {
                std::thread::sleep(Duration::from_millis(100));
                Err("unplugged".into())
            }
            fn label(&self) -> String {
                "test".into()
            }
        }
        let db = Arc::new(Mutex::new(db::open(std::path::Path::new(":memory:")).unwrap()));
        let p = Pending { what: "Name".into(), value: "x".into(), cmd: 7, counter: 1, sent_ts: now(), flooded: true, dbm: None, keep: false, db_row: 0 };
        let known = BTreeMap::from([(NODE.to_string(), NodeView { id: NODE.into(), power_kept: Some(5), power_sent_ts: Some(9), pending: Some(p), ..Default::default() })]);
        let g = start(Box::new(Gone), db, known, Arc::new(|_| String::new()), Default::default(), Arc::new(|_, _, _| None), |_| {});
        for _ in 0..200 {
            if !g.snapshot().running {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let s = g.snapshot();
        assert_eq!(s.error.as_deref(), Some("unplugged"));
        assert_eq!(s.nodes[NODE].last.as_ref().unwrap().result, "no answer");
        let h = g.hand_over();
        assert_eq!((h[NODE].power_kept, h[NODE].pending.is_none()), (Some(5), true));
    }

    /// The loop hands the install watch the answer, the beacons and the end of the gateway
    #[test]
    fn an_install_is_watched() {
        let dir = std::env::temp_dir().join(format!("aln-gw-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Arc::new(Mutex::new(db::open(&dir.join("t.sqlite")).unwrap()));
        let sent = Arc::new(Mutex::new(Vec::new()));
        let key = Arc::new(Mutex::new(None));
        let status = RemoteStatus { id: NODE.into(), fw: Some("0.18.0".into()), ..Default::default() };
        let known = BTreeMap::from([(NODE.to_string(), NodeView { id: NODE.into(), status: Some(status), ..Default::default() })]);
        let g = start(Box::new(Fake { out: vec![], sent: sent.clone() }), db.clone(), known, Arc::new(|_| "allowed".into()), key, Arc::new(|_, _, _| None), |_| {});
        let p = |what: &str, counter| Pending {
            what: what.into(), value: String::new(), cmd: crate::sign::CMD_SET, counter, sent_ts: now(), flooded: false, dbm: None, keep: false, db_row: 0,
        };
        let t = fwup::Transfer::new(NODE, "test".into(), Some("0.20.0".into()), vec![0; 2000], [1; 28], Instant::now(), now());
        *g.fw.lock().unwrap() = Some(t);
        wait(&g, "staged", |v| v.phase == "staged");
        g.fw_install(NODE, "INSTALL".into(), p(INSTALL, 9)).unwrap();
        let v = wait(&g, "back on the air", |v| v.install.as_ref().is_some_and(|i| i.title == "The node is back"));
        assert_eq!(v.phase, "installing");
        let log: Vec<_> = v.install.unwrap().log.into_iter().map(|n| n.text).collect();
        assert!(log.iter().any(|l| l.contains("accepted the install")), "{log:?}");
        // the node is not asked at the moment it restarts
        assert!(!sent.lock().unwrap().iter().any(|l| l.starts_with("status")));
        let again = fwup::Transfer::new(NODE, "test".into(), None, vec![0; 2000], [1; 28], Instant::now(), now());
        assert!(g.fw_begin(again, "x".into(), p("Firmware image", 10)).is_err());
        g.stop();
        wait(&g, "the gateway gone", |v| v.install.as_ref().is_some_and(|i| i.over && i.title.contains("lost sight")));
        let n: i64 = db.lock().unwrap().query_row("SELECT count(*) FROM command WHERE what = 'Firmware install' AND result = 'The node is back'", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
        assert!(g.state.lock().unwrap().gateway.as_deref() != Some(GW));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
