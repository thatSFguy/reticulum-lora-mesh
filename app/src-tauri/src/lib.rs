//! RLM desktop app: set up and look after the nodes of a mesh.
//! The interface is `app/ui/index.html`; this is the native side: USB serial, Bluetooth, the
//! read-only gateway and its history.

pub mod alerts;
pub mod ble;
pub mod console;
pub mod db;
pub mod flash;
pub mod fwup;
pub mod gateway;
pub mod install;
pub mod keystore;
pub mod link;
pub mod settings;
pub mod setup;
pub mod sign;
pub mod serial;
mod tiles;
pub mod update;
mod watch;

use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{Emitter, Manager, State};

struct AppState {
    db: Arc<Mutex<rusqlite::Connection>>,
    gw: Mutex<Option<gateway::Gateway>>,
    /// The controller key, when one is loaded
    ks: Arc<Mutex<Option<keystore::KeyStore>>>,
    /// Its public half, for the gateway's snapshots
    key_pub: Arc<Mutex<Option<String>>>,
    /// The gateway to hold, and why it is not connected
    want: Arc<Mutex<Option<link::Target>>>,
    why: Arc<Mutex<String>>,
    /// Counts the operator's choices, so an attempt begun before the last one is dropped
    choice: AtomicU64,
    settings: Arc<Mutex<settings::Settings>>,
    /// Held while a port is read, set up or flashed: the reconnecting waits meanwhile
    usb: Arc<Mutex<()>>,
    dir: std::path::PathBuf,
    tile_cache: std::path::PathBuf,
}

/// Say why there is no connection, while the app keeps trying
fn dress(mut s: gateway::Snapshot, want: &Mutex<Option<link::Target>>, why: &Mutex<String>, set: &Mutex<settings::Settings>) -> gateway::Snapshot {
    if !s.running && want.lock().unwrap().is_some() && set.lock().unwrap().reconnect {
        let why = why.lock().unwrap().clone();
        s.retrying = Some(if why.is_empty() { s.error.clone().unwrap_or_default() } else { why });
    }
    s
}

impl AppState {
    /// The mesh as the gateway sees it; without one, what the history knows
    fn snapshot(&self) -> gateway::Snapshot {
        let live = self.gw.lock().unwrap().as_ref().map(|g| g.snapshot());
        let s = live.unwrap_or_else(|| {
            let db = self.db.lock().unwrap();
            gateway::Snapshot {
                nodes: gateway::from_history(&db),
                removed: db::removed(&db).unwrap_or_default(),
                forgotten: db::forgotten(&db).unwrap_or_default(),
                now: gateway::now(),
                key_pub: self.key_pub.lock().unwrap().clone(),
                ..Default::default()
            }
        });
        dress(s, &self.want, &self.why, &self.settings)
    }

    /// The operator chose a gateway (or none): remember it for the next start
    fn choose(&self, t: Option<link::Target>) {
        self.choice.fetch_add(1, Ordering::SeqCst);
        self.why.lock().unwrap().clear();
        *self.want.lock().unwrap() = t.clone();
        let mut s = self.settings.lock().unwrap();
        s.gateway = t;
        let _ = s.save(&self.dir);
    }

    /// Whether this port belongs to the gateway, connected or awaited
    fn is_gateway_port(&self, port: &str) -> bool {
        matches!(&*self.want.lock().unwrap(), Some(link::Target::Usb { port: p, .. }) if p == port)
    }
}

const GATEWAY_PORT: &str = "This node is the gateway. Press Stop gateway first.";

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[tauri::command]
fn list_ports() -> Result<Vec<serial::PortInfo>, String> {
    serial::list_ports()
}

/// Read one node over USB (blocking serial work runs off the UI thread)
#[tauri::command]
async fn read_node(state: State<'_, AppState>, port: String) -> Result<serial::NodeRead, String> {
    let usb = state.usb.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _busy = usb.lock().unwrap_or_else(|e| e.into_inner());
        serial::read_node(&port)
    })
    .await
    .map_err(err)?
}

/// Look for nodes over Bluetooth
#[tauri::command]
async fn ble_scan(secs: Option<u64>) -> Result<Vec<ble::BleNode>, String> {
    ble::scan(secs.unwrap_or(6)).await
}

/// Read one node over Bluetooth; pairs first when a PIN is given
#[tauri::command]
async fn ble_read_node(address: String, pin: Option<String>) -> Result<serial::NodeRead, String> {
    ble::read_node(&address, pin.as_deref()).await
}

#[tauri::command]
async fn ble_unpair(address: String) -> Result<(), String> {
    ble::unpair(&address).await
}

// ---- Gateway ----

fn start_gateway(app: tauri::AppHandle, st: &AppState, conn: Box<dyn serial::Conn>, again: bool) {
    let mut known = gateway::from_history(&st.db.lock().unwrap());
    if let Some(old) = st.gw.lock().unwrap().take() {
        old.stop();
        if again {
            known = old.hand_over();
        }
    }
    st.why.lock().unwrap().clear();
    let (want, why, set) = (st.want.clone(), st.why.clone(), st.settings.clone());
    let ks = st.ks.clone();
    let acl: gateway::Acl = Arc::new(move |v: &gateway::NodeView| {
        let ks = ks.lock().unwrap();
        let Some(ks) = ks.as_ref() else { return String::new() };
        if v.is_gateway {
            "allowed".into()
        } else if v.verified && (v.pub_hex.as_deref().is_some_and(|p| ks.allowed(p)) || ks.allowed_id(&v.id)) {
            "allowed".into() // an id is the hash of the key: approving one approves the other
        } else if v.verified {
            "pending".into()
        } else if ks.allowed_id(&v.id) {
            "allowed_id".into()
        } else {
            "unverified".into()
        }
    });
    let (ks, db) = (st.ks.clone(), st.db.clone());
    let keeper: gateway::Keeper = Arc::new(move |id: &str, dbm: i32, confirm: bool| {
        let target = sign::parse_id(id).ok()?;
        let mut ks = ks.lock().unwrap();
        let ks = ks.as_mut()?;
        let counter = ks.next().ok()?;
        let (msg, cmd) = if confirm { (sign::confirm(&target, dbm, counter, ks.key()), sign::CMD_CONFIRM) } else { (sign::power(&target, dbm, counter, ks.key()).ok()?, sign::CMD_POWER) };
        let value = format!("{dbm} dBm (kept)");
        let row = db::add_command(&db.lock().unwrap(), gateway::now(), id, "Transmit power", &value, counter).ok()?;
        Some((sign::ctrlsend(&msg), pending("Transmit power", &value, cmd, counter, Some(dbm), true, row)))
    });
    let g = gateway::start(conn, st.db.clone(), known, acl, st.key_pub.clone(), keeper, move |snap| {
        let _ = app.emit("gateway", dress(snap, &want, &why, &set));
    });
    *st.gw.lock().unwrap() = Some(g);
}

fn pending(what: &str, value: &str, cmd: u8, counter: u32, dbm: Option<i32>, keep: bool, db_row: i64) -> gateway::Pending {
    gateway::Pending {
        what: what.into(),
        value: value.into(),
        cmd,
        counter,
        sent_ts: gateway::now(),
        flooded: false,
        dbm,
        keep,
        db_row,
    }
}

fn emit_state(app: &tauri::AppHandle, st: &AppState) {
    let _ = app.emit("gateway", st.snapshot());
}

/// Open the connection to a gateway; may take a while
fn open(t: &link::Target) -> Result<Box<dyn serial::Conn>, String> {
    Ok(match t {
        link::Target::Usb { port, .. } => Box::new(serial::open_usb(port)?),
        link::Target::Ble { address } => Box::new(ble::open_conn(address, None)?),
    })
}

/// Reconnecting (`link.rs`), for the running app
struct Keeper(tauri::AppHandle);

impl link::Host for Keeper {
    fn wanted(&self) -> Option<link::Target> {
        let st = self.0.state::<AppState>();
        let on = st.settings.lock().unwrap().reconnect;
        let t = st.want.lock().unwrap().clone();
        t.filter(|_| on)
    }
    fn connected(&self) -> bool {
        self.0.state::<AppState>().gw.lock().unwrap().as_ref().is_some_and(|g| g.state.lock().unwrap().running)
    }
    fn ports(&self) -> Vec<serial::PortInfo> {
        serial::list_ports().unwrap_or_default()
    }
    fn connect(&self, t: &link::Target) -> Result<(), String> {
        let st = self.0.state::<AppState>();
        let Ok(_busy) = st.usb.try_lock() else { return Err("another node is being read or set up".into()) };
        let choice = st.choice.load(Ordering::SeqCst);
        let conn = open(t)?;
        if st.choice.load(Ordering::SeqCst) != choice {
            return Ok(()); // the operator chose something else meanwhile
        }
        *st.want.lock().unwrap() = Some(t.clone()); // the port may be another one now
        start_gateway(self.0.clone(), &st, conn, true);
        Ok(())
    }
    fn waiting(&self, why: &str) {
        let st = self.0.state::<AppState>();
        if st.want.lock().unwrap().is_none() {
            return;
        }
        let new = std::mem::replace(&mut *st.why.lock().unwrap(), why.into()) != why;
        if new {
            emit_state(&self.0, &st);
        }
    }
}

fn keep_connected(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let (k, mut r) = (Keeper(app), link::Retry::default());
        loop {
            link::tick(&k, &mut r, gateway::now());
            std::thread::sleep(std::time::Duration::from_secs(2));
        }
    });
}

/// Alerts (`alerts.rs`): look every 10 s, keep them, show them
fn keep_watch(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let st = app.state::<AppState>();
        let open = db::open_alerts(&st.db.lock().unwrap()).unwrap_or_default().into_iter().collect();
        let mut w = alerts::Watch::new(open);
        let usual = Mutex::new(std::collections::BTreeMap::<String, (u64, Option<i32>)>::new());
        loop {
            std::thread::sleep(std::time::Duration::from_secs(10));
            let now = gateway::now();
            let s = st.snapshot();
            let cfg = st.settings.lock().unwrap().clone();
            let wanted = st.want.lock().unwrap().is_some();
            let usual_of = |id: &str| {
                let mut u = usual.lock().unwrap();
                let e = u.entry(id.to_string()).or_default();
                if now >= e.0 + 3600 {
                    *e = (now, db::usual_noise(&st.db.lock().unwrap(), id, now));
                }
                e.1
            };
            let mobile = alerts::mobile(&s, &db::mobile(&st.db.lock().unwrap()).unwrap_or_default());
            gateway::set_followed(&mobile);
            let news = w.check(&s, &cfg, &mobile, wanted, &usual_of, now);
            let mut changed = !news.is_empty();
            {
                let db = st.db.lock().unwrap();
                for n in &news {
                    let _ = db::add_news(&db, now, n);
                }
                let still = |id: &str, kind: &str| {
                    !s.removed.contains_key(id)
                        && !s.forgotten.contains_key(id)
                        && match kind {
                            alerts::SILENT => cfg.alert_silent && !mobile.contains(id),
                            alerts::BATT => cfg.alert_batt,
                            alerts::NOISE => cfg.alert_noise,
                            _ => wanted,
                        }
                };
                changed |= db::close_alerts(&db, now, &still).unwrap_or(false);
            }
            if changed {
                let _ = app.emit("alerts", db::alerts(&st.db.lock().unwrap()).unwrap_or_default());
            }
            if cfg.notify {
                use tauri_plugin_notification::NotificationExt;
                for n in &news {
                    let _ = app.notification().builder().title("RLM").body(&n.text).show();
                }
            }
        }
    });
}

#[tauri::command]
fn alerts_list(state: State<'_, AppState>) -> Result<Vec<db::Alert>, String> {
    db::alerts(&state.db.lock().unwrap())
}

/// Empty the list of alerts. A trouble that still lasts is not told again; a new one is.
#[tauri::command]
fn alerts_clear(state: State<'_, AppState>) -> Result<Vec<db::Alert>, String> {
    let db = state.db.lock().unwrap();
    db::clear_alerts(&db)?;
    db::alerts(&db)
}

// ---- Settings of the app ----

#[tauri::command]
fn settings_get(state: State<'_, AppState>) -> settings::Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn settings_set(app: tauri::AppHandle, state: State<'_, AppState>, value: settings::Settings) -> Result<(), String> {
    value.check()?;
    let background = value.background;
    if background {
        tray(&app)?;
    }
    {
        let mut s = state.settings.lock().unwrap();
        let gateway = s.gateway.clone(); // not the page's to change
        let new = settings::Settings { gateway, ..value };
        new.save(&state.dir)?;
        gateway::set_ask_every(new.ask_min);
        gateway::set_ping_every(new.ping_min);
        *s = new;
    }
    if !background {
        let _ = app.remove_tray_by_id("rlm");
    }
    emit_state(&app, &state);
    Ok(())
}

fn show(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// The icon next to the clock, while the app may run without its window
fn tray(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    if app.tray_by_id("rlm").is_some() {
        return Ok(());
    }
    let open = MenuItem::with_id(app, "open", "Open RLM", true, None::<&str>).map_err(err)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>).map_err(err)?;
    let menu = Menu::with_items(app, &[&open, &quit]).map_err(err)?;
    let mut b = TrayIconBuilder::with_id("rlm").tooltip("RLM").menu(&menu).show_menu_on_left_click(false);
    if let Some(i) = app.default_window_icon() {
        b = b.icon(i.clone());
    }
    b.on_menu_event(|app, e| match e.id().as_ref() {
        "open" => show(app),
        "quit" => app.exit(0),
        _ => {}
    })
    .on_tray_icon_event(|t, e| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
            show(t.app_handle());
        }
    })
    .build(app)
    .map(|_| ())
    .map_err(|e| format!("Could not put the app next to the clock: {e}"))
}

// ---- Newer version ----

#[tauri::command]
async fn update_check() -> Result<Option<update::Update>, String> {
    tauri::async_runtime::spawn_blocking(update::check).await.map_err(err)?
}

/// Open one of the project's release pages in the browser; nothing else
#[tauri::command]
fn open_page(url: String) -> Result<(), String> {
    let rest = url.strip_prefix(update::PAGES).ok_or("Not a page of this project")?;
    if !rest.bytes().all(|c| c.is_ascii_alphanumeric() || b"/.-".contains(&c)) {
        return Err("Not a page of this project".into());
    }
    open::that_detached(&url).map_err(err)
}

// ---- History ----

#[tauri::command]
fn node_history(state: State<'_, AppState>, id: String, days: u32) -> Result<db::Graphs, String> {
    db::graphs(&state.db.lock().unwrap(), &id, days.clamp(1, 365), gateway::now())
}

/// Write the whole history as a table to the Downloads folder; returns the file's path
#[tauri::command]
fn history_export(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<String, String> {
    let text = db::csv(&state.db.lock().unwrap())?;
    let dir = app.path().download_dir().unwrap_or_else(|_| state.dir.clone());
    let file = dir.join(format!("RLM-history-{}.csv", gateway::now()));
    std::fs::write(&file, text).map_err(|e| format!("Could not write {}: {e}", file.display()))?;
    Ok(file.display().to_string())
}

// ---- A new node, over USB ----

/// Put a board's firmware on it. Progress goes out as "flash" events.
#[tauri::command]
async fn node_flash(app: tauri::AppHandle, state: State<'_, AppState>, port: String, board: String, erase: bool) -> Result<(), String> {
    if state.is_gateway_port(&port) {
        return Err(GATEWAY_PORT.into());
    }
    let usb = state.usb.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _busy = usb.lock().unwrap_or_else(|e| e.into_inner());
        let tell = |phase: &str, text: &str, pct: u32| {
            let _ = app.emit("flash", flash::View { phase: phase.into(), text: text.into(), pct });
        };
        let r = (|| {
            let fam = flash::family_of(&board)?;
            let at = serial::list_ports()?.into_iter().find(|p| p.name == port).ok_or("The board was unplugged")?;
            if at.family != fam {
                return Err("The chosen firmware is for another kind of board than the one plugged in.".to_string());
            }
            tell("working", "Downloading the firmware", 0);
            let mut told = |t: &str, pct: u32| tell("working", t, pct);
            match fam {
                serial::Family::Nrf52 => {
                    let d = flash::parse_dfu(&fw_get(&format!("{board}.dfu.json"), 4 * 1024 * 1024)?)?;
                    flash::nrf52(&at, &d, &mut told)
                }
                serial::Family::Esp32 => {
                    let m = flash::parse_manifest(&fw_get(&format!("{board}.manifest.json"), 100_000)?, &board)?;
                    let mut files = Vec::new();
                    for (n, at) in m.parts {
                        let d = fw_get(&n, 16 * 1024 * 1024)?;
                        files.push((n, at, d));
                    }
                    flash::esp32(&at, &m.chip, &flash::esp_plan(files, erase)?, &mut told)
                }
            }
        })();
        match &r {
            Ok(()) => tell("done", "The firmware is on the board. It is starting now.", 100),
            Err(e) => tell("failed", e, 0),
        }
        r
    })
    .await
    .map_err(err)?
}

/// Name, role and trusted key of a node on USB. Progress goes out as "setup" events.
#[tauri::command]
async fn node_setup(app: tauri::AppHandle, state: State<'_, AppState>, port: String, plan: setup::Plan) -> Result<setup::Done, String> {
    if state.is_gateway_port(&port) {
        return Err(GATEWAY_PORT.into());
    }
    let (usb, key, trust, app2) = (state.usb.clone(), state.key_pub.lock().unwrap().clone(), plan.trust, app.clone());
    let done = tauri::async_runtime::spawn_blocking(move || {
        let _busy = usb.lock().unwrap_or_else(|e| e.into_inner());
        let mut c = serial::Setup::open(&port)?;
        setup::run(&mut c, &plan, key.as_deref(), &mut |t| {
            let _ = app2.emit("setup", t);
        })
    })
    .await
    .map_err(err)??;
    if trust {
        // the node on this cable trusts this key now: approve it here as well
        if let Some(ks) = state.ks.lock().unwrap().as_mut() {
            ks.approve_id(&done.id)?;
        }
        emit_state(&app, &state);
    }
    Ok(done)
}

// ---- Controller key ----

/// The public half of the loaded key, if any
#[tauri::command]
fn key_status(state: State<'_, AppState>) -> Option<String> {
    state.key_pub.lock().unwrap().clone()
}

/// Adopt a key from the text of a key file the operator picked
#[tauri::command]
fn key_import(app: tauri::AppHandle, state: State<'_, AppState>, text: String) -> Result<String, String> {
    let ks = keystore::KeyStore::import(&state.dir, &text)?;
    let p = ks.pub_hex();
    *state.ks.lock().unwrap() = Some(ks);
    *state.key_pub.lock().unwrap() = Some(p.clone());
    emit_state(&app, &state);
    Ok(p)
}

/// Remove the key from this computer
#[tauri::command]
fn key_forget(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    keystore::KeyStore::forget(&state.dir)?;
    *state.ks.lock().unwrap() = None;
    *state.key_pub.lock().unwrap() = None;
    emit_state(&app, &state);
    Ok(())
}

/// Allow (or stop allowing) commands to a node. One whose identity the gateway verified is
/// approved by its key; one it cannot verify (out of its direct range) by its id.
#[tauri::command]
fn node_approve(app: tauri::AppHandle, state: State<'_, AppState>, id: String, allow: bool) -> Result<(), String> {
    sign::parse_id(&id)?;
    let pub_hex = {
        let gw = state.gw.lock().unwrap();
        let s = gw.as_ref().ok_or("The gateway is not connected")?.snapshot();
        let v = s.nodes.get(&id).ok_or("Unknown node")?;
        if v.verified { v.pub_hex.clone() } else { None }
    };
    {
        let mut ks = state.ks.lock().unwrap();
        let ks = ks.as_mut().ok_or("Load the controller key first")?;
        match (allow, pub_hex) {
            (true, Some(p)) => ks.approve(&p)?,
            (true, None) => ks.approve_id(&id)?,
            (false, p) => {
                if let Some(p) = p {
                    ks.revoke(&p)?;
                }
                ks.revoke_id(&id)?;
            }
        }
    }
    emit_state(&app, &state);
    Ok(())
}

/// Send one signed command to one node. `what`: name, power, confirm, beacon, sleep, lowbatt,
/// battcal, loc, relay, rxboost, duty, ble, reboot. `value` as the form gives it.
#[tauri::command]
fn node_command(app: tauri::AppHandle, state: State<'_, AppState>, id: String, what: String, value: serde_json::Value) -> Result<(), String> {
    let gw = state.gw.lock().unwrap();
    let g = gw.as_ref().ok_or("The gateway is not connected")?;
    g.check(&id)?;
    let target = sign::parse_id(&id)?;
    let s = |v: &serde_json::Value| v.as_str().map(str::trim).unwrap_or("").to_string();
    let n = |v: &serde_json::Value| v.as_i64().or_else(|| v.as_str().and_then(|x| x.trim().parse().ok()));
    let mut ks_guard = state.ks.lock().unwrap();
    let ks = ks_guard.as_mut().ok_or("Load the controller key first")?;
    // check the value before spending a counter
    enum Build { Set(u8, [u8; 32]), Power(i32), Confirm(i32), Ble(bool) }
    let (label, shown, build) = match what.as_str() {
        "name" => { let v = s(&value); ("Name", if v.is_empty() { "(none)".into() } else { v.clone() }, Build::Set(sign::SET_NAME, sign::name_value(&v)?)) }
        "power" => { let d = n(&value).ok_or("Power in dBm")? as i32; sign::power(&target, d, 0, ks.key())?; ("Transmit power", format!("{d} dBm"), Build::Power(d)) }
        "savepower" => { let d = n(&value).ok_or("Power in dBm")? as i32; (gateway::SAVE_POWER, format!("{d} dBm"), Build::Set(sign::SET_POWER, sign::power_value(d)?)) }
        "confirm" => { let d = n(&value).ok_or("Power in dBm")? as i32; ("Keep transmit power", format!("{d} dBm"), Build::Confirm(d)) }
        "beacon" => { let v = n(&value).unwrap_or(0) as u32; ("Beacon interval", if v == 0 { "automatic".into() } else { format!("{v} s") }, Build::Set(sign::SET_BEACON, sign::beacon_value(v)?)) }
        "sleep" => { let on = value.as_bool().unwrap_or(false); ("Sleep between radio events", if on { "on" } else { "off" }.into(), Build::Set(sign::SET_SLEEP, sign::bool_value(on))) }
        "relay" => { let on = value.as_bool().unwrap_or(true); ("Relay for other nodes", if on { "on" } else { "off" }.into(), Build::Set(sign::SET_RELAY, sign::bool_value(on))) }
        "rxboost" => { let v = s(&value); ("Receive gain boost", if v == "default" { "the board's default".into() } else { v.clone() }, Build::Set(sign::SET_RXBOOST, sign::rxboost_value(&v)?)) }
        "duty" => { let p = n(&value).and_then(|v| u32::try_from(v).ok()).unwrap_or(0); ("Transmit limit", if p == 100 { "none".into() } else { format!("{p} %") }, Build::Set(sign::SET_DUTY, sign::duty_value(p)?)) }
        "lowbatt" => {
            let cut = n(&value["cutoff"]).unwrap_or(0) as u32;
            let res = n(&value["resume"]).unwrap_or(0) as u32;
            let shown = if cut == 0 { "off".into() } else if res == 0 { format!("{cut} mV") } else { format!("{cut} mV, resume {res} mV") };
            ("Low-battery cut-off", shown, Build::Set(sign::SET_LOWBATT, sign::lowbatt_value(cut, res)?))
        }
        "battcal" => { let mv = n(&value).and_then(|v| u32::try_from(v).ok()).ok_or("The battery voltage, from a meter")?; ("Battery calibration", format!("{:.2} V", mv as f64 / 1000.0), Build::Set(sign::SET_BATTCAL, sign::battcal_value(mv)?)) }
        "loc" => { let c = s(&value); ("Location", if c.is_empty() { "none".into() } else { c.to_ascii_uppercase() }, Build::Set(sign::SET_LOC, sign::loc_value(&c)?)) }
        "ble" => { let on = value.as_bool().unwrap_or(false); ("Bluetooth", if on { "on (restarts)" } else { "off (restarts)" }.into(), Build::Ble(on)) }
        "reboot" => ("Restart", "now".into(), Build::Set(sign::SET_REBOOT, [0; 32])),
        _ => return Err(format!("Unknown setting: {what}")),
    };
    let counter = ks.next()?;
    let (msg, cmd, dbm) = match build {
        Build::Set(k, v) => (sign::set(&target, k, v, counter, ks.key()), sign::CMD_SET, None),
        Build::Power(d) => (sign::power(&target, d, counter, ks.key())?, sign::CMD_POWER, Some(d)),
        Build::Confirm(d) => (sign::confirm(&target, d, counter, ks.key()), sign::CMD_CONFIRM, Some(d)),
        Build::Ble(on) => (sign::ble(&target, on, counter, ks.key()), sign::CMD_BLE, None),
    };
    drop(ks_guard);
    let row = db::add_command(&state.db.lock().unwrap(), gateway::now(), &id, label, &shown, counter)?;
    g.send_command(&id, sign::ctrlsend(&msg), pending(label, &shown, cmd, counter, dbm, false, row))?;
    let _ = app.emit("gateway", g.snapshot());
    Ok(())
}

// ---- Firmware update by radio ----

/// Where the board images come from: the web flasher's copies of the newest build
const FW_BASE: &str = "https://thatsfguy.github.io/reticulum-lora-mesh/fw/";
const FW_AGENT: &str = concat!("RLM-desktop/", env!("CARGO_PKG_VERSION"), " (desktop app; firmware update)");

fn fw_get(name: &str, limit: u64) -> Result<Vec<u8>, String> {
    ureq::get(&format!("{FW_BASE}{name}"))
        .header("User-Agent", FW_AGENT)
        .call()
        .and_then(|mut r| r.body_mut().with_config().limit(limit).read_to_vec())
        .map_err(|e| format!("Could not download {name}: {e}"))
}

/// The version of the images on offer, for the screen
#[tauri::command]
async fn fw_version() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let v = fw_get("version.txt", 200)?;
        Ok(String::from_utf8_lossy(&v).trim().to_string())
    })
    .await
    .map_err(err)?
}

/// Send an image to a node: a board's image from the web flasher (`board`, e.g.
/// "rak-4631-nrf52840") or a file the operator picked (`file`, base64, named `label`).
#[tauri::command]
async fn fw_start(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    board: Option<String>,
    file: Option<String>,
    label: String,
) -> Result<(), String> {
    // what the node runs now, when it is a release: there may be a difference file from it
    let runs = {
        let gw = state.gw.lock().unwrap();
        let g = gw.as_ref().ok_or("The gateway is not connected")?;
        let v = g.check(&id)?;
        if v.is_gateway {
            return Err("This node is the gateway: update it over USB (Nearby nodes, Install firmware)".into());
        }
        v.status.and_then(|s| s.fw).filter(|f| fwup::is_release(f))
    };
    // the version is read with the image, and believed only if it is in it
    let (img, version, patch) = match (file, board) {
        (Some(b64), _) => {
            use base64::Engine;
            base64::engine::general_purpose::STANDARD.decode(b64).map_err(|_| "The file could not be read").map(|i| (i, None, None))?
        }
        (None, Some(b)) => {
            if !b.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-') {
                return Err("Unknown board".into());
            }
            tauri::async_runtime::spawn_blocking(move || {
                let img = fw_get(&format!("{b}.app.bin"), fwup::MAX_IMAGE as u64 + 1)?;
                let v = fw_get("version.txt", 200).map(|v| String::from_utf8_lossy(&v).trim().to_string()).ok();
                let v = v.filter(|v| install::image_has(&img, v));
                // none for this pair is the usual case: then the whole image goes
                let patch = runs
                    .and_then(|r| fw_get(&format!("patch/{b}-from-{r}.patch"), fwup::MAX_IMAGE as u64 / 2).ok())
                    .filter(|p| fwup::check_patch(p));
                Ok::<_, String>((img, v, patch))
            })
            .await
            .map_err(err)??
        }
        _ => return Err("Pick a board or a file".into()),
    };
    let label = version.as_ref().map_or_else(|| label.clone(), |v| format!("{label} ({v})"));
    fwup::check_image(&img)?;
    let hash = fwup::image_hash(&img);
    let gw = state.gw.lock().unwrap();
    let g = gw.as_ref().ok_or("The gateway is not connected")?;
    g.check(&id)?;
    let target = sign::parse_id(&id)?;
    let shown = match &patch {
        Some(p) => format!("{label}, difference file of {} KB", p.len().div_ceil(1024)),
        None => format!("{label}, {} KB", img.len().div_ceil(1024)),
    };
    // With a difference file: its manifest first, and the whole image's signed now for a
    // node that cannot use it (the later counter, so it is still good then)
    let (line, counter, whole) = {
        let mut ks = state.ks.lock().unwrap();
        let ks = ks.as_mut().ok_or("Load the controller key first")?;
        let mut signed = |v: [u8; 32]| -> Result<(String, u32), String> {
            let counter = ks.next()?;
            Ok((sign::ctrlsend(&sign::set(&target, sign::SET_FW, v, counter, ks.key())), counter))
        };
        match &patch {
            Some(p) => {
                let (line, counter) = signed(fwup::patch_manifest_value(p.len(), &hash))?;
                (line, counter, Some(signed(fwup::manifest_value(img.len(), &hash))?.0))
            }
            None => {
                let (line, counter) = signed(fwup::manifest_value(img.len(), &hash))?;
                (line, counter, None)
            }
        }
    };
    let row = db::add_command(&state.db.lock().unwrap(), gateway::now(), &id, "Firmware image", &shown, counter)?;
    let mut t = fwup::Transfer::new(&id, label, version, img, hash, std::time::Instant::now(), gateway::now());
    if let (Some(p), Some(w)) = (patch, whole) {
        t = t.with_patch(p, w);
    }
    g.fw_begin(t, line, pending("Firmware image", &shown, sign::CMD_SET, counter, None, false, row))?;
    let _ = app.emit("gateway", g.snapshot());
    Ok(())
}

#[tauri::command]
fn fw_stop(app: tauri::AppHandle, state: State<'_, AppState>) {
    if let Some(g) = state.gw.lock().unwrap().as_ref() {
        g.fw_stop();
        let _ = app.emit("gateway", g.snapshot());
    }
}

/// Install the image the node holds complete and checked; it restarts into it
#[tauri::command]
fn fw_install(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let gw = state.gw.lock().unwrap();
    let g = gw.as_ref().ok_or("The gateway is not connected")?;
    let (id, hash) = g.fw_staged().ok_or("No image is ready to install")?;
    g.check(&id)?;
    let target = sign::parse_id(&id)?;
    let (line, counter) = {
        let mut ks = state.ks.lock().unwrap();
        let ks = ks.as_mut().ok_or("Load the controller key first")?;
        let counter = ks.next()?;
        (sign::ctrlsend(&sign::set(&target, sign::SET_FWGO, fwup::install_value(&hash), counter, ks.key())), counter)
    };
    let row = db::add_command(&state.db.lock().unwrap(), gateway::now(), &id, gateway::INSTALL, "restart into it", counter)?;
    g.fw_install(&id, line, pending(gateway::INSTALL, "restart into it", sign::CMD_SET, counter, None, false, row))?;
    let _ = app.emit("gateway", g.snapshot());
    Ok(())
}

/// Hold a node open over USB and see the mesh through it
#[tauri::command]
async fn gateway_start_usb(app: tauri::AppHandle, state: State<'_, AppState>, port: String) -> Result<(), String> {
    let p = serial::list_ports()?.into_iter().find(|p| p.name == port).ok_or_else(|| format!("{port} is not a supported board, or it was unplugged"))?;
    start_chosen(app, &state, link::Target::usb(&p), None).await
}

/// Hold a node open over Bluetooth; pairs first when a PIN is given
#[tauri::command]
async fn gateway_start_ble(app: tauri::AppHandle, state: State<'_, AppState>, address: String, pin: Option<String>) -> Result<(), String> {
    start_chosen(app, &state, link::Target::Ble { address }, pin).await
}

async fn start_chosen(app: tauri::AppHandle, state: &AppState, t: link::Target, pin: Option<String>) -> Result<(), String> {
    state.choose(None);
    let choice = state.choice.load(Ordering::SeqCst);
    if let Some(old) = state.gw.lock().unwrap().take() {
        old.stop();
    }
    let (t2, usb) = (t.clone(), state.usb.clone());
    let conn = tauri::async_runtime::spawn_blocking(move || {
        let _busy = usb.lock().unwrap_or_else(|e| e.into_inner());
        std::thread::sleep(std::time::Duration::from_millis(400)); // the old connection closes
        match (&t2, pin) {
            (link::Target::Ble { address }, Some(pin)) => ble::open_conn(address, Some(&pin)).map(|c| Box::new(c) as Box<dyn serial::Conn>),
            _ => open(&t2),
        }
    })
    .await
    .map_err(err)??;
    if state.choice.load(Ordering::SeqCst) != choice {
        return Ok(()); // another gateway was chosen, or none, while this one connected
    }
    state.choose(Some(t));
    start_gateway(app, state, conn, false);
    Ok(())
}

#[tauri::command]
fn gateway_stop(app: tauri::AppHandle, state: State<'_, AppState>) {
    state.choose(None);
    if let Some(g) = state.gw.lock().unwrap().take() {
        g.stop();
    }
    emit_state(&app, &state);
}

/// The current view; with no gateway running, what the history knows
#[tauri::command]
fn gateway_state(state: State<'_, AppState>) -> gateway::Snapshot {
    state.snapshot()
}

/// Ask this node for its status next (still within the airtime budget)
#[tauri::command]
fn gateway_ask(state: State<'_, AppState>, id: String) {
    if let Some(g) = state.gw.lock().unwrap().as_ref() {
        g.ask_now(&id);
    }
}

/// Send one ping to a node: the route there and back, in its `ping` once the answer is in
#[tauri::command]
fn node_ping(app: tauri::AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    sign::parse_id(&id)?;
    let gw = state.gw.lock().unwrap();
    let g = gw.as_ref().ok_or("The gateway is not connected")?;
    g.ping(&id.to_ascii_uppercase())?;
    let _ = app.emit("gateway", g.snapshot());
    Ok(())
}

/// The pings sent to a node before, newest first
#[tauri::command]
fn node_pings(state: State<'_, AppState>, id: String) -> Result<Vec<db::PingRow>, String> {
    db::pings(&state.db.lock().unwrap(), &id, 200)
}

/// Take a node off the list, or (`remove` false) show it again. Its history and its approval stay.
/// `forget`: off the list only until it is heard again; otherwise hidden until shown again.
#[tauri::command]
fn node_remove(app: tauri::AppHandle, state: State<'_, AppState>, id: String, remove: bool, forget: Option<bool>) -> Result<(), String> {
    sign::parse_id(&id)?;
    let forget = forget.unwrap_or(false);
    let gw = state.gw.lock().unwrap();
    if remove {
        if let Some(g) = gw.as_ref() {
            g.remove_node(&id, forget)?;
        }
        let db = state.db.lock().unwrap();
        if forget {
            db::set_forgotten(&db, &id, true, gateway::now())?;
        } else {
            db::set_removed(&db, &id, true, gateway::now())?;
        }
    } else {
        let known = {
            let db = state.db.lock().unwrap();
            db::set_forgotten(&db, &id, false, 0)?;
            db::set_removed(&db, &id, false, gateway::now())?;
            gateway::from_history(&db).remove(&id)
        };
        if let Some(g) = gw.as_ref() {
            g.restore_node(&id, known);
        }
    }
    drop(gw);
    emit_state(&app, &state);
    Ok(())
}

// ---- Map ----

/// Where the operator placed nodes on the map
#[tauri::command]
fn placed_list(state: State<'_, AppState>) -> Result<std::collections::BTreeMap<String, db::Placed>, String> {
    db::placed(&state.db.lock().unwrap())
}

/// Place a node on the map (kept in the app only), or with no position take it off
#[tauri::command]
fn place_node(state: State<'_, AppState>, id: String, lat: Option<f64>, lon: Option<f64>) -> Result<(), String> {
    let pos = match (lat, lon) {
        (Some(a), Some(o)) if (-90.0..=90.0).contains(&a) && (-180.0..=180.0).contains(&o) => Some((a, o)),
        (None, None) => None,
        _ => return Err("Not a position".into()),
    };
    db::place(&state.db.lock().unwrap(), &id, pos, gateway::now())
}

/// Nodes the operator called mobile or fixed
#[tauri::command]
fn mobile_list(state: State<'_, AppState>) -> Result<std::collections::BTreeMap<String, bool>, String> {
    db::mobile(&state.db.lock().unwrap())
}

/// A mobile node is carried around: no place on the map, and no alert when it is silent
#[tauri::command]
fn node_mobile(state: State<'_, AppState>, id: String, mobile: bool) -> Result<(), String> {
    sign::parse_id(&id)?;
    db::set_mobile(&state.db.lock().unwrap(), &id, mobile)
}

/// Street map tiles: only cached ones when `offline`
#[tauri::command]
fn tiles_offline(offline: bool) {
    tiles::OFFLINE.store(offline, std::sync::atomic::Ordering::Relaxed);
}

/// What the About window shows: this build, and where the app keeps its files
#[tauri::command]
fn app_info(state: State<'_, AppState>) -> serde_json::Value {
    serde_json::json!({
        "version": env!("CARGO_PKG_VERSION"),
        "commit": env!("ALN_COMMIT"),
        "data_dir": state.dir.display().to_string(),
        "tile_dir": state.tile_cache.display().to_string(),
    })
}

#[tauri::command]
fn tiles_stats(state: State<'_, AppState>) -> (u64, u64) {
    tiles::stats(&state.tile_cache)
}

#[tauri::command]
fn tiles_clear(state: State<'_, AppState>) -> Result<(), String> {
    match std::fs::remove_dir_all(&state.tile_cache) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// A size remembered from a larger screen must not reach outside this one
fn fit(w: &tauri::WebviewWindow) {
    let (Ok(Some(m)), Ok(inner), Ok(outer)) = (w.current_monitor(), w.inner_size(), w.outer_size()) else { return };
    let room = m.work_area().size;
    let (dw, dh) = (outer.width.saturating_sub(room.width), outer.height.saturating_sub(room.height));
    if dw > 0 || dh > 0 {
        let _ = w.set_size(tauri::PhysicalSize::new(inner.width - dw.min(inner.width), inner.height - dh.min(inner.height)));
        let _ = w.set_position(m.work_area().position);
    }
}

pub fn run() {
    tauri::Builder::default()
        // first: a second start only brings the running app forward
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_notification::init())
        .plugin({
            use tauri_plugin_window_state::StateFlags as F;
            tauri_plugin_window_state::Builder::default().with_state_flags(F::SIZE | F::POSITION | F::MAXIMIZED).build()
        })
        .on_window_event(|w, e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                if w.state::<AppState>().settings.lock().unwrap().background && w.app_handle().tray_by_id("rlm").is_some() {
                    api.prevent_close();
                    let _ = w.hide();
                }
            }
        })
        .register_asynchronous_uri_scheme_protocol("tiles", |ctx, request, responder| {
            let cache = ctx.app_handle().state::<AppState>().tile_cache.clone();
            std::thread::spawn(move || responder.respond(tiles::serve(cache, request)));
        })
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let db = db::open(&dir.join("history.sqlite"))?;
            let ks = keystore::KeyStore::open(&dir).unwrap_or(None);
            let key_pub = ks.as_ref().map(|k| k.pub_hex());
            let set = settings::Settings::load(&dir);
            gateway::set_ask_every(if set.check().is_ok() { set.ask_min } else { 5 });
            gateway::set_ping_every(if set.check().is_ok() { set.ping_min } else { 0 });
            app.manage(AppState {
                db: Arc::new(Mutex::new(db)),
                gw: Mutex::new(None),
                ks: Arc::new(Mutex::new(ks)),
                key_pub: Arc::new(Mutex::new(key_pub)),
                want: Arc::new(Mutex::new(None)),
                why: Default::default(),
                choice: AtomicU64::new(0),
                settings: Arc::new(Mutex::new(set.clone())),
                usb: Default::default(),
                dir: dir.clone(),
                tile_cache: app.path().app_cache_dir()?.join("tiles"),
            });
            watch::start(app.handle().clone());
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_title(&format!("RLM {} ({})", env!("CARGO_PKG_VERSION"), env!("ALN_COMMIT")));
                fit(&w);
            }
            if set.background {
                let _ = tray(app.handle());
            }
            // `--gateway <port>`: start with that USB node as the gateway
            let args: Vec<String> = std::env::args().collect();
            if let Some(port) = args.iter().position(|a| a == "--gateway").and_then(|i| args.get(i + 1)).cloned() {
                let handle = app.handle().clone();
                std::thread::spawn(move || match serial::open_usb(&port) {
                    Ok(conn) => start_gateway(handle.clone(), &handle.state::<AppState>(), Box::new(conn), false),
                    Err(e) => eprintln!("--gateway {port}: {e}"),
                });
            } else if set.reconnect {
                *app.state::<AppState>().want.lock().unwrap() = set.gateway;
            }
            keep_connected(app.handle().clone());
            keep_watch(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_ports,
            read_node,
            ble_scan,
            ble_read_node,
            ble_unpair,
            gateway_start_usb,
            gateway_start_ble,
            gateway_stop,
            gateway_state,
            gateway_ask,
            node_ping,
            node_pings,
            key_status,
            key_import,
            key_forget,
            node_approve,
            node_command,
            node_remove,
            alerts_list,
            alerts_clear,
            settings_get,
            settings_set,
            update_check,
            open_page,
            node_history,
            history_export,
            node_flash,
            node_setup,
            fw_version,
            fw_start,
            fw_stop,
            fw_install,
            placed_list,
            place_node,
            mobile_list,
            node_mobile,
            tiles_offline,
            tiles_stats,
            app_info,
            tiles_clear
        ])
        .run(tauri::generate_context!())
        .expect("error while running the app");
}
