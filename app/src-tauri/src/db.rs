//! History: every status reply and battery report the gateway hears, with its time, in SQLite
//! (`history.sqlite` in the app's data folder). Health answers need a node's past, not one reading.

use rusqlite::{params, Connection};
use std::path::Path;

use crate::console::{BattReport, Neighbor, RemoteStatus};

pub fn open(path: &Path) -> Result<Connection, String> {
    let c = Connection::open(path).map_err(|e| e.to_string())?;
    c.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS status (
           ts INTEGER NOT NULL, id TEXT NOT NULL, via TEXT NOT NULL,
           fw TEXT, up_min INTEGER, sf INTEGER, power_dbm INTEGER, batt_mv INTEGER, batt_pct INTEGER,
           role TEXT, ble INTEGER, name TEXT, cell TEXT);
         CREATE INDEX IF NOT EXISTS status_id_ts ON status(id, ts);
         -- one row per neighbour in a status reply, as the reporting node `src` sees `dst`:
         -- q_rx = how well src hears dst, q_tx = how well dst hears src (NULL = not hearing)
         CREATE TABLE IF NOT EXISTS link (
           ts INTEGER NOT NULL, src TEXT NOT NULL, dst TEXT NOT NULL,
           q_rx INTEGER, q_tx INTEGER, rssi INTEGER, snr INTEGER);
         CREATE INDEX IF NOT EXISTS link_src_ts ON link(src, ts);
         CREATE TABLE IF NOT EXISTS batt (
           ts INTEGER NOT NULL, id TEXT NOT NULL, mv INTEGER, pct INTEGER, age_s INTEGER NOT NULL);
         CREATE INDEX IF NOT EXISTS batt_id_ts ON batt(id, ts);
         -- every signed command sent from here, and what came of it
         CREATE TABLE IF NOT EXISTS command (
           ts INTEGER NOT NULL, id TEXT NOT NULL, what TEXT NOT NULL, value TEXT NOT NULL,
           counter INTEGER NOT NULL, result TEXT, result_ts INTEGER);
         -- where the operator put a node on the map: kept in the app only, never sent
         CREATE TABLE IF NOT EXISTS placed (
           id TEXT PRIMARY KEY, lat REAL NOT NULL, lon REAL NOT NULL, ts INTEGER NOT NULL);
         -- nodes the operator took off the list, and when; their history is kept
         CREATE TABLE IF NOT EXISTS removed (id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
         -- nodes the operator removed for good, and when: back on the list when heard again
         CREATE TABLE IF NOT EXISTS forgotten (id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
         -- nodes the operator called mobile (1) or fixed (0); others go by their board (`alerts.rs`)
         CREATE TABLE IF NOT EXISTS mobile (id TEXT PRIMARY KEY, mobile INTEGER NOT NULL);
         -- troubles told to the operator (`alerts.rs`); id '' = the gateway connection
         CREATE TABLE IF NOT EXISTS alert (
           ts INTEGER NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, over_ts INTEGER,
           cleared INTEGER NOT NULL DEFAULT 0);
         -- pings sent from the gateway (since 0.2.12): ms NULL = no answer; the ways as JSON
         CREATE TABLE IF NOT EXISTS ping (
           ts INTEGER NOT NULL, id TEXT NOT NULL, ms INTEGER, way_out TEXT NOT NULL, way_back TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS ping_id_ts ON ping(id, ts);",
    )
    .map_err(|e| e.to_string())?;
    // added in 0.2.4; an older history gets the column once
    if c.prepare("SELECT noise_dbm FROM status LIMIT 0").is_err() {
        c.execute_batch("ALTER TABLE status ADD COLUMN noise_dbm INTEGER").map_err(|e| e.to_string())?;
    }
    // added in 0.2.6
    if c.prepare("SELECT board FROM status LIMIT 0").is_err() {
        c.execute_batch("ALTER TABLE status ADD COLUMN board TEXT").map_err(|e| e.to_string())?;
    }
    // added in 0.2.7
    if c.prepare("SELECT cleared FROM alert LIMIT 0").is_err() {
        c.execute_batch("ALTER TABLE alert ADD COLUMN cleared INTEGER NOT NULL DEFAULT 0").map_err(|e| e.to_string())?;
    }
    // added in 0.2.16: the gateway's route when the ping went out, and who sent it
    if c.prepare("SELECT route FROM ping LIMIT 0").is_err() {
        c.execute_batch("ALTER TABLE ping ADD COLUMN route TEXT; ALTER TABLE ping ADD COLUMN auto INTEGER NOT NULL DEFAULT 0").map_err(|e| e.to_string())?;
    }
    Ok(c)
}

/// `via`: "air" for a reply heard through the gateway, "local" for the gateway node itself.
pub fn add_status(c: &Connection, ts: u64, via: &str, s: &RemoteStatus) -> Result<(), String> {
    let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO status (ts,id,via,fw,up_min,sf,power_dbm,batt_mv,batt_pct,role,ble,name,cell,noise_dbm,board)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
        params![ts as i64, s.id, via, s.fw, s.up_min, s.sf, s.power_dbm, s.batt_mv, s.batt_pct, s.role, s.ble, s.name, s.cell, s.noise_dbm, s.board],
    )
    .map_err(|e| e.to_string())?;
    for n in &s.nbrs {
        tx.execute(
            "INSERT INTO link (ts,src,dst,q_rx,q_tx,rssi,snr) VALUES (?1,?2,?3,?4,?5,?6,?7)",
            // an old reading is not a measurement of this moment: the quality is, the signal is not
            params![ts as i64, s.id, n.id, n.q_rx, n.q_tx, n.rssi.filter(|_| !n.signal_old()), n.snr.filter(|_| !n.signal_old())],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

pub fn add_batt(c: &Connection, ts: u64, b: &BattReport) -> Result<(), String> {
    c.execute(
        "INSERT INTO batt (ts,id,mv,pct,age_s) VALUES (?1,?2,?3,?4,?5)",
        params![ts as i64, b.id, b.mv, b.pct, b.age_s],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

pub fn add_command(c: &Connection, ts: u64, id: &str, what: &str, value: &str, counter: u32) -> Result<i64, String> {
    c.execute(
        "INSERT INTO command (ts,id,what,value,counter) VALUES (?1,?2,?3,?4,?5)",
        params![ts as i64, id, what, value, counter],
    )
    .map_err(|e| e.to_string())?;
    Ok(c.last_insert_rowid())
}

pub fn finish_command(c: &Connection, row: i64, ts: u64, result: &str) -> Result<(), String> {
    c.execute("UPDATE command SET result = ?1, result_ts = ?2 WHERE rowid = ?3", params![result, ts as i64, row])
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct Placed {
    pub lat: f64,
    pub lon: f64,
    pub ts: u64,
}

pub fn placed(c: &Connection) -> Result<std::collections::BTreeMap<String, Placed>, String> {
    let mut q = c.prepare("SELECT id, lat, lon, ts FROM placed").map_err(|e| e.to_string())?;
    let rows = q
        .query_map([], |r| Ok((r.get::<_, String>(0)?, Placed { lat: r.get(1)?, lon: r.get(2)?, ts: r.get::<_, i64>(3)? as u64 })))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// Put a node on the map, or (None) take it off
pub fn place(c: &Connection, id: &str, pos: Option<(f64, f64)>, ts: u64) -> Result<(), String> {
    match pos {
        Some((lat, lon)) => c.execute(
            "INSERT INTO placed (id,lat,lon,ts) VALUES (?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET lat=?2, lon=?3, ts=?4",
            params![id, lat, lon, ts as i64],
        ),
        None => c.execute("DELETE FROM placed WHERE id = ?1", params![id]),
    }
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// What the operator said about nodes being carried around
pub fn mobile(c: &Connection) -> Result<std::collections::BTreeMap<String, bool>, String> {
    let mut q = c.prepare("SELECT id, mobile FROM mobile").map_err(|e| e.to_string())?;
    let rows = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

pub fn set_mobile(c: &Connection, id: &str, mobile: bool) -> Result<(), String> {
    c.execute("INSERT OR REPLACE INTO mobile (id,mobile) VALUES (?1,?2)", params![id, mobile]).map(|_| ()).map_err(|e| e.to_string())
}

/// The nodes taken off the list, and when
pub fn removed(c: &Connection) -> Result<std::collections::BTreeMap<String, u64>, String> {
    let mut q = c.prepare("SELECT id, ts FROM removed").map_err(|e| e.to_string())?;
    let rows = q.query_map([], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64))).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// The nodes removed until they are heard again, and when
pub fn forgotten(c: &Connection) -> Result<std::collections::BTreeMap<String, u64>, String> {
    let mut q = c.prepare("SELECT id, ts FROM forgotten").map_err(|e| e.to_string())?;
    let rows = q.query_map([], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64))).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// Remove a node until it is heard again, or (`forget` false) end that
pub fn set_forgotten(c: &Connection, id: &str, forget: bool, ts: u64) -> Result<(), String> {
    if forget {
        c.execute("INSERT OR REPLACE INTO forgotten (id,ts) VALUES (?1,?2)", params![id, ts as i64])
    } else {
        c.execute("DELETE FROM forgotten WHERE id = ?1", params![id])
    }
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// Take a node off the list, or (`remove` false) put it back
pub fn set_removed(c: &Connection, id: &str, remove: bool, ts: u64) -> Result<(), String> {
    if remove {
        c.execute("INSERT OR REPLACE INTO removed (id,ts) VALUES (?1,?2)", params![id, ts as i64])
    } else {
        c.execute("DELETE FROM removed WHERE id = ?1", params![id])
    }
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Alert {
    pub ts: u64,
    pub id: String,
    pub kind: String,
    pub text: String,
    /// When it was over; None while it lasts
    pub over_ts: Option<u64>,
}

/// Keep what the operator is told: a new trouble, or the end of an open one
pub fn add_news(c: &Connection, ts: u64, n: &crate::alerts::News) -> Result<(), String> {
    if n.over {
        c.execute("UPDATE alert SET over_ts = ?1 WHERE id = ?2 AND kind = ?3 AND over_ts IS NULL", params![ts as i64, n.id, n.kind])
    } else {
        c.execute("INSERT INTO alert (ts,id,kind,text) VALUES (?1,?2,?3,?4)", params![ts as i64, n.id, n.kind, n.text])
    }
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// The newest alerts, and every one still open, without those the operator cleared away
pub fn alerts(c: &Connection) -> Result<Vec<Alert>, String> {
    let mut q = c
        .prepare("SELECT ts,id,kind,text,over_ts FROM alert WHERE cleared = 0 AND (over_ts IS NULL OR rowid > (SELECT COALESCE(MAX(rowid),0) FROM alert) - 100) ORDER BY ts DESC, rowid DESC")
        .map_err(|e| e.to_string())?;
    let rows = q
        .query_map([], |r| {
            Ok(Alert { ts: r.get::<_, i64>(0)? as u64, id: r.get(1)?, kind: r.get(2)?, text: r.get(3)?, over_ts: r.get::<_, Option<i64>>(4)?.map(|t| t as u64) })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// Every trouble that still lasts, as (node, kind): the cleared ones too, so that a trouble the
/// operator cleared from the list is not told again while it goes on.
pub fn open_alerts(c: &Connection) -> Result<Vec<(String, String)>, String> {
    let mut q = c.prepare("SELECT id,kind FROM alert WHERE over_ts IS NULL").map_err(|e| e.to_string())?;
    let rows = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// Empty the list the operator sees. The history table keeps every row.
pub fn clear_alerts(c: &Connection) -> Result<(), String> {
    c.execute("UPDATE alert SET cleared = 1 WHERE cleared = 0", []).map(|_| ()).map_err(|e| e.to_string())
}

/// Close open alerts that no longer apply (the node was removed, the alert turned off)
pub fn close_alerts(c: &Connection, ts: u64, still: &dyn Fn(&str, &str) -> bool) -> Result<bool, String> {
    let mut any = false;
    for (id, kind) in open_alerts(c)?.into_iter().filter(|(id, kind)| !still(id, kind)) {
        any = true;
        add_news(c, ts, &crate::alerts::News { id, kind, over: true, text: String::new() })?;
    }
    Ok(any)
}

/// A node's usual noise: the middle of its readings of the last week, without the last hour.
/// None with too few to say.
pub fn usual_noise(c: &Connection, id: &str, now: u64) -> Option<i32> {
    let mut q = c
        .prepare("SELECT noise_dbm FROM status WHERE id = ?1 AND ts BETWEEN ?2 AND ?3 AND noise_dbm IS NOT NULL ORDER BY noise_dbm")
        .ok()?;
    let v: Vec<i32> = q.query_map(params![id, now as i64 - 7 * 86400, now as i64 - 3600], |r| r.get(0)).ok()?.filter_map(Result::ok).collect();
    (v.len() >= 12).then(|| v[v.len() / 2])
}

/// One point of a graph: the average over `step` seconds
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Point {
    pub ts: u64,
    pub v: f64,
}

/// A ping as kept in the history
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct PingRow {
    pub ts: u64,
    /// Round trip, ms; None = no answer
    pub ms: Option<u32>,
    pub out: Vec<crate::console::PingHop>,
    pub back: Vec<crate::console::PingHop>,
    /// The gateway's route to the node when the ping went out; None = none, or a ping from before 0.2.16
    pub route: Option<crate::gateway::RouteView>,
    /// Sent by the app itself
    pub auto: bool,
}

pub fn add_ping(c: &Connection, ts: u64, id: &str, p: &crate::gateway::PingView) -> Result<(), String> {
    let json = |w: &Vec<crate::console::PingHop>| serde_json::to_string(w).unwrap_or_else(|_| "[]".into());
    let route = p.route.as_ref().and_then(|r| serde_json::to_string(r).ok());
    c.execute("INSERT INTO ping (ts,id,ms,way_out,way_back,route,auto) VALUES (?1,?2,?3,?4,?5,?6,?7)", params![ts as i64, id, p.ms, json(&p.out), json(&p.back), route, p.auto])
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// The newest pings to a node, newest first
pub fn pings(c: &Connection, id: &str, limit: u32) -> Result<Vec<PingRow>, String> {
    let mut q = c.prepare("SELECT ts, ms, way_out, way_back, route, auto FROM ping WHERE id = ?1 ORDER BY ts DESC, rowid DESC LIMIT ?2").map_err(|e| e.to_string())?;
    let way = |t: String| serde_json::from_str(&t).unwrap_or_default();
    let rows = q
        .query_map(params![id, limit], |r| Ok(PingRow {
                ts: r.get::<_, i64>(0)? as u64,
                ms: r.get(1)?,
                out: way(r.get(2)?),
                back: way(r.get(3)?),
                route: r.get::<_, Option<String>>(4)?.and_then(|t| serde_json::from_str(&t).ok()),
                auto: r.get(5)?,
            }))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Graphs {
    pub from: u64,
    pub to: u64,
    pub step: u64,
    /// Volts
    pub batt: Vec<Point>,
    /// dBm
    pub noise: Vec<Point>,
}

/// A node's battery and noise over the last `days`, in at most about 240 points each
pub fn graphs(c: &Connection, id: &str, days: u32, now: u64) -> Result<Graphs, String> {
    let from = now.saturating_sub(days as u64 * 86400);
    let step = (days as u64 * 86400 / 240).max(300);
    let points = |sql: &str| -> Result<Vec<Point>, String> {
        let mut q = c.prepare(sql).map_err(|e| e.to_string())?;
        let rows = q
            .query_map(params![id, from as i64, now as i64, step as i64], |r| Ok(Point { ts: r.get::<_, i64>(0)? as u64, v: r.get(1)? }))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
    };
    Ok(Graphs {
        from,
        to: now,
        step,
        batt: points(
            "SELECT t/?4*?4 + ?4/2, AVG(mv)/1000.0 FROM (
               SELECT ts t, batt_mv mv FROM status WHERE id = ?1
               UNION ALL SELECT ts - age_s, mv FROM batt WHERE id = ?1)
             WHERE t BETWEEN ?2 AND ?3 AND mv > 0 GROUP BY t/?4 ORDER BY 1",
        )?,
        noise: points("SELECT ts/?4*?4 + ?4/2, AVG(noise_dbm) FROM status WHERE id = ?1 AND ts BETWEEN ?2 AND ?3 AND noise_dbm IS NOT NULL GROUP BY ts/?4 ORDER BY 1")?,
    })
}

/// Every status reply as a table for a spreadsheet, oldest first
pub fn csv(c: &Connection) -> Result<String, String> {
    let mut q = c
        .prepare(
            "SELECT strftime('%Y-%m-%d %H:%M:%S', ts, 'unixepoch'), id, COALESCE(name,''), COALESCE(fw,''), COALESCE(role,''),
               up_min, batt_mv, batt_pct, power_dbm, noise_dbm, COALESCE(cell,'') FROM status ORDER BY ts, rowid",
        )
        .map_err(|e| e.to_string())?;
    let mut out = String::from("time (UTC),node,name,firmware,role,up (min),battery (mV),battery (%),power (dBm),noise (dBm),location\r\n");
    let mut rows = q.query([]).map_err(|e| e.to_string())?;
    while let Some(r) = rows.next().map_err(|e| e.to_string())? {
        let mut f = Vec::new();
        for i in 0..11 {
            f.push(match r.get_ref(i).map_err(|e| e.to_string())? {
                rusqlite::types::ValueRef::Integer(n) => n.to_string(),
                rusqlite::types::ValueRef::Text(t) => cell(&String::from_utf8_lossy(t)),
                _ => String::new(),
            });
        }
        out.push_str(&f.join(","));
        out.push_str("\r\n");
    }
    Ok(out)
}

/// Text from nodes comes over the air: a spreadsheet must not take it for a formula
fn cell(t: &str) -> String {
    let t = if t.starts_with(['=', '+', '-', '@', '\t', '\r']) { format!("'{t}") } else { t.to_string() };
    if t.contains([',', '"', '\n', '\r']) { format!("\"{}\"", t.replace('"', "\"\"")) } else { t }
}

/// The noise at a node, exact only from a neighbour it hears weakly (SNR of 6 or less): the signal
/// strength includes the noise, and the SNR of a strong one reads at most about 12.
pub fn exact_noise(nbrs: &[Neighbor]) -> Option<i32> {
    nbrs.iter()
        .filter(|n| !n.signal_old())
        .filter_map(|n| Some((n.rssi.filter(|r| *r != 0)? as f64, n.snr.filter(|s| *s <= 6)? as f64)))
        .map(|(rssi, snr)| (rssi - 10.0 * (1.0 + 10f64.powf(snr / 10.0)).log10()).round() as i32)
        .min()
}

/// The last time a node's noise could be measured: when, and dBm
pub fn last_noise(c: &Connection, id: &str) -> Option<(u64, i32)> {
    let ts: i64 = c
        .query_row("SELECT MAX(ts) FROM link WHERE src = ?1 AND snr <= 6 AND rssi != 0", params![id], |r| r.get(0))
        .ok()?;
    let mut q = c.prepare("SELECT dst,q_rx,q_tx,rssi,snr FROM link WHERE src = ?1 AND ts = ?2").ok()?;
    let nbrs: Vec<Neighbor> = q
        .query_map(params![id, ts], |r| {
            Ok(Neighbor { id: r.get(0)?, q_rx: r.get(1)?, q_tx: r.get(2)?, rssi: r.get(3)?, snr: r.get(4)?, age_s: None })
        })
        .ok()?
        .filter_map(Result::ok)
        .collect();
    exact_noise(&nbrs).map(|n| (ts as u64, n))
}

/// The newest status of every node, with its neighbours: what the app knew when it last ran.
pub fn latest(c: &Connection) -> Result<Vec<(u64, String, RemoteStatus)>, String> {
    let mut q = c
        .prepare(
            "SELECT s.ts,s.via,s.id,s.fw,s.up_min,s.sf,s.power_dbm,s.batt_mv,s.batt_pct,s.role,s.ble,s.name,s.cell,
                    (SELECT board FROM status b WHERE b.id = s.id AND b.board IS NOT NULL ORDER BY b.ts DESC LIMIT 1)
             FROM status s JOIN (SELECT id, MAX(ts) m FROM status GROUP BY id) l ON s.id = l.id AND s.ts = l.m",
        )
        .map_err(|e| e.to_string())?;
    let rows = q
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)? as u64,
                r.get::<_, String>(1)?,
                RemoteStatus {
                    id: r.get(2)?,
                    fw: r.get(3)?,
                    up_min: r.get(4)?,
                    sf: r.get(5)?,
                    power_dbm: r.get(6)?,
                    batt_mv: r.get(7)?,
                    batt_pct: r.get(8)?,
                    role: r.get(9)?,
                    ble: r.get(10)?,
                    name: r.get(11)?,
                    cell: r.get(12)?,
                    settings: None,   // not kept: shown from the newest reply only
                    board: r.get(13)?, // the last it reported: not every reply says
                    noise_dbm: None,
                    nbrs: Vec::new(),
                },
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        let (ts, via, mut s) = row.map_err(|e| e.to_string())?;
        let mut l = c
            .prepare("SELECT dst,q_rx,q_tx,rssi,snr FROM link WHERE src = ?1 AND ts = ?2")
            .map_err(|e| e.to_string())?;
        s.nbrs = l
            .query_map(params![s.id, ts as i64], |r| {
                Ok(Neighbor { id: r.get(0)?, q_rx: r.get(1)?, q_tx: r.get(2)?, rssi: r.get(3)?, snr: r.get(4)?, age_s: None })
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        out.push((ts, via, s));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_board_is_known_after_a_start() {
        let c = open(Path::new(":memory:")).unwrap();
        let s = RemoteStatus { id: "A".into(), board: Some("heltec-v4-esp32s3".into()), ..Default::default() };
        add_status(&c, 100, "air", &s).unwrap();
        add_status(&c, 200, "air", &RemoteStatus { board: None, ..s.clone() }).unwrap();
        add_status(&c, 200, "air", &RemoteStatus { id: "B".into(), board: None, ..s }).unwrap();
        let b: Vec<_> = latest(&c).unwrap().into_iter().map(|(ts, _, s)| (s.id, ts, s.board)).collect();
        assert!(b.contains(&("A".into(), 200, Some("heltec-v4-esp32s3".into()))) && b.contains(&("B".into(), 200, None)));
    }

    #[test]
    fn an_older_history_gets_the_new_columns() {
        let p = std::env::temp_dir().join(format!("rlm-old-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&p);
        let c = Connection::open(&p).unwrap();
        c.execute_batch("CREATE TABLE status (ts INTEGER NOT NULL, id TEXT NOT NULL, via TEXT NOT NULL, fw TEXT, up_min INTEGER, sf INTEGER, power_dbm INTEGER, batt_mv INTEGER, batt_pct INTEGER, role TEXT, ble INTEGER, name TEXT, cell TEXT);
            INSERT INTO status (ts,id,via,name) VALUES (5,'A','air','Ridge');").unwrap();
        drop(c);
        for _ in 0..2 {
            let l = latest(&open(&p).unwrap()).unwrap();
            assert_eq!((l.len(), l[0].2.name.as_deref(), l[0].2.board.as_deref()), (1, Some("Ridge"), None));
        }
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn remembers_the_last_exact_noise() {
        let c = open(Path::new(":memory:")).unwrap();
        let n = |rssi, snr| Neighbor { id: format!("N{rssi}"), q_rx: 90, q_tx: None, rssi: Some(rssi), snr: Some(snr), age_s: None };
        let mut s = RemoteStatus { id: "A".into(), nbrs: vec![n(-46, 11)], ..Default::default() };
        add_status(&c, 100, "air", &s).unwrap();
        assert_eq!(last_noise(&c, "A"), None);
        s.nbrs.push(n(-85, -8));
        add_status(&c, 200, "air", &s).unwrap();
        s.nbrs.pop();
        add_status(&c, 300, "air", &s).unwrap();
        assert_eq!(last_noise(&c, "A"), Some((200, -86)));
    }

    fn at(c: &Connection, ts: u64, id: &str, mv: u32, noise: Option<i32>) {
        add_status(c, ts, "air", &RemoteStatus { id: id.into(), batt_mv: Some(mv), noise_dbm: noise, ..Default::default() }).unwrap();
    }

    #[test]
    fn graphs_average_and_keep_gaps() {
        let c = open(Path::new(":memory:")).unwrap();
        let now = 10_000_200;
        at(&c, now - 250, "A", 4000, Some(-110));
        at(&c, now - 310, "A", 0, None);
        at(&c, now - 86_000, "A", 3600, None);
        at(&c, now - 3 * 86_400, "A", 3000, None);
        at(&c, now - 250, "B", 1000, Some(-50));
        // a broadcast heard late counts when it was sent
        add_batt(&c, now, &BattReport { id: "A".into(), mv: Some(3800), pct: None, age_s: 40_000 }).unwrap();
        let g = graphs(&c, "A", 1, now).unwrap();
        assert_eq!(g.batt.iter().map(|p| p.v).collect::<Vec<_>>(), [3.6, 3.8, 4.0]);
        assert!(g.batt[1].ts.abs_diff(now - 40_000) <= g.step);
        assert_eq!(g.noise.iter().map(|p| p.v).collect::<Vec<_>>(), [-110.0]);
        assert_eq!(graphs(&c, "A", 7, now).unwrap().batt[0].v, 3.0);
        for i in 0..5000 {
            at(&c, now - i * 120, "C", 4000, Some(-100));
        }
        let g = graphs(&c, "C", 7, now).unwrap();
        assert!((200..=242).contains(&g.batt.len()), "{}", g.batt.len());
    }

    #[test]
    fn usual_noise_needs_a_past() {
        let c = open(Path::new(":memory:")).unwrap();
        let now = 5_000_000;
        for i in 0..11 {
            at(&c, now - 4000 - i * 300, "A", 0, Some(-110));
        }
        assert_eq!(usual_noise(&c, "A", now), None);
        for i in 0..4 {
            at(&c, now - 60 * (i + 1), "A", 0, Some(-70));      // the trouble itself is not the usual
            at(&c, now - 20_000 - i, "A", 0, Some(-80));
        }
        assert_eq!(usual_noise(&c, "A", now), Some(-110));
    }

    #[test]
    fn alerts_open_and_close() {
        let c = open(Path::new(":memory:")).unwrap();
        let n = |id: &str, kind: &str, over| crate::alerts::News { id: id.into(), kind: kind.into(), over, text: format!("{id} {kind}") };
        for (ts, id, k) in [(1, "A", "silent"), (2, "A", "battery"), (3, "B", "silent")] {
            add_news(&c, ts, &n(id, k, false)).unwrap();
        }
        add_news(&c, 9, &n("A", "silent", true)).unwrap();
        let l = alerts(&c).unwrap();
        assert_eq!(l.iter().map(|a| (a.ts, a.over_ts)).collect::<Vec<_>>(), [(3, None), (2, None), (1, Some(9))]);
        assert!(close_alerts(&c, 10, &|id, _| id != "B").unwrap());
        assert!(!close_alerts(&c, 11, &|id, _| id != "B").unwrap());
        assert_eq!(alerts(&c).unwrap()[0].over_ts, Some(10));
    }

    #[test]
    fn cleared_alerts_stay_away() {
        let c = open(Path::new(":memory:")).unwrap();
        let n = |id: &str, over| crate::alerts::News { id: id.into(), kind: "silent".into(), over, text: format!("{id} is silent") };
        add_news(&c, 1, &n("A", false)).unwrap();
        add_news(&c, 2, &n("B", false)).unwrap();
        add_news(&c, 3, &n("B", true)).unwrap();
        clear_alerts(&c).unwrap();
        assert!(alerts(&c).unwrap().is_empty());
        // A is still silent: known as open, so it is not told a second time
        assert_eq!(open_alerts(&c).unwrap(), [("A".to_string(), "silent".to_string())]);
        // it ends, unseen; the next trouble shows again
        add_news(&c, 4, &n("A", true)).unwrap();
        assert!(alerts(&c).unwrap().is_empty() && open_alerts(&c).unwrap().is_empty());
        add_news(&c, 5, &n("A", false)).unwrap();
        assert_eq!(alerts(&c).unwrap().iter().map(|a| a.ts).collect::<Vec<_>>(), [5]);
        // a cleared trouble that no longer applies is closed like any other
        clear_alerts(&c).unwrap();
        assert!(close_alerts(&c, 6, &|_, _| false).unwrap());
        assert!(open_alerts(&c).unwrap().is_empty());
    }

    #[test]
    fn a_table_for_a_spreadsheet() {
        let c = open(Path::new(":memory:")).unwrap();
        let s = RemoteStatus { id: "A1".into(), name: Some("=HYPERLINK(\"x\"),2".into()), batt_mv: Some(3900), noise_dbm: Some(-101), ..Default::default() };
        add_status(&c, 86_400, "air", &s).unwrap();
        let t = csv(&c).unwrap();
        let l: Vec<_> = t.split("\r\n").collect();
        assert_eq!(l[1], "1970-01-02 00:00:00,A1,\"'=HYPERLINK(\"\"x\"\"),2\",,,,3900,,,-101,");
        assert_eq!(l[0].split(',').count(), 11);
    }

    #[test]
    fn a_history_from_an_older_app_gets_the_noise() {
        let p = std::env::temp_dir().join(format!("rlm-db-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&p);
        Connection::open(&p).unwrap().execute_batch("CREATE TABLE status (ts INTEGER NOT NULL, id TEXT NOT NULL, via TEXT NOT NULL, fw TEXT, up_min INTEGER, sf INTEGER, power_dbm INTEGER, batt_mv INTEGER, batt_pct INTEGER, role TEXT, ble INTEGER, name TEXT, cell TEXT); INSERT INTO status (ts,id,via,batt_mv) VALUES (50,'A','air',3700);").unwrap();
        for _ in 0..2 {
            let c = open(&p).unwrap();
            at(&c, 60, "A", 3800, Some(-99));
            assert_eq!(latest(&c).unwrap()[0].2.batt_mv, Some(3800));
        }
        for x in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{x}", p.display()));
        }
    }

    #[test]
    fn keeps_and_returns_the_newest() {
        let c = open(Path::new(":memory:")).unwrap();
        let mut s = RemoteStatus { id: "A".into(), batt_mv: Some(4000), ..Default::default() };
        s.nbrs.push(Neighbor { id: "B".into(), q_rx: 90, q_tx: None, rssi: Some(-50), snr: Some(9), age_s: None });
        add_status(&c, 100, "air", &s).unwrap();
        s.batt_mv = Some(3900);
        s.nbrs[0].q_rx = 70;
        add_status(&c, 200, "air", &s).unwrap();
        let l = latest(&c).unwrap();
        assert_eq!(l.len(), 1);
        assert_eq!(l[0].0, 200);
        assert_eq!(l[0].2.batt_mv, Some(3900));
        assert_eq!(l[0].2.nbrs, vec![Neighbor { id: "B".into(), q_rx: 70, q_tx: None, rssi: Some(-50), snr: Some(9), age_s: None }]);
    }
    #[test]
    fn an_old_signal_reading_is_not_stored_as_a_measurement() {
        let c = open(Path::new(":memory:")).unwrap();
        let mut s = RemoteStatus { id: "A".into(), ..Default::default() };
        let n = |id: &str, age| Neighbor { id: id.into(), q_rx: 80, q_tx: Some(70), rssi: Some(-90), snr: Some(2), age_s: age };
        s.nbrs = vec![n("FRESH", Some(30)), n("OLD", Some(400)), n("UNKNOWN", None)];
        add_status(&c, 100, "local", &s).unwrap();
        let rows: Vec<(String, i32, Option<i32>, Option<i32>)> = c
            .prepare("SELECT dst,q_rx,rssi,snr FROM link ORDER BY dst").unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(rows, vec![
            ("FRESH".into(), 80, Some(-90), Some(2)),
            ("OLD".into(), 80, None, None),          // the quality is current, the signal is not
            ("UNKNOWN".into(), 80, Some(-90), Some(2)),
        ]);
        // and the noise estimate does not use it
        assert_eq!(exact_noise(&[n("OLD", Some(400))]), None);
        assert!(exact_noise(&[n("FRESH", Some(30))]).is_some());
    }

}
