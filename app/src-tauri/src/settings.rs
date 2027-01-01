//! What the operator chose in the app itself, kept in `settings.json` in the app's data folder.
//! A missing or damaged file gives the defaults: the app must always start.

use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::link::Target;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Settings {
    /// Connect to the last gateway when the app starts, and again when the connection drops
    pub reconnect: bool,
    /// The gateway in use when the app last ran; None after "Stop gateway"
    pub gateway: Option<Target>,
    /// Show alerts as notifications of the computer too
    pub notify: bool,
    pub alert_silent: bool,
    /// Minutes without a word from a node
    pub silent_min: u32,
    /// Minutes between two status questions to the same node
    pub ask_min: u32,
    /// Minutes between two pings to each mobile node, 0 = none
    pub ping_min: u32,
    pub alert_batt: bool,
    /// Percent
    pub batt_pct: u32,
    pub alert_noise: bool,
    /// dB above what is usual for the node
    pub noise_db: u32,
    /// Closing the window leaves the app running next to the clock
    pub background: bool,
    /// Ask GitHub once a day whether there is a newer version
    pub update_check: bool,
    /// "system" (as the computer is set), "light" or "dark"
    pub theme: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            reconnect: true,
            gateway: None,
            notify: true,
            alert_silent: true,
            silent_min: 30,
            ask_min: 5,
            ping_min: 0,
            alert_batt: true,
            batt_pct: 20,
            alert_noise: true,
            noise_db: 10,
            background: false,
            update_check: true,
            theme: "system".into(),
        }
    }
}

const FILE: &str = "settings.json";

impl Settings {
    pub fn load(dir: &Path) -> Settings {
        std::fs::read(dir.join(FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    /// Written whole beside the old file first, so a crash cannot leave half a file
    pub fn save(&self, dir: &Path) -> Result<(), String> {
        let tmp = dir.join("settings.json.part");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?)
            .and_then(|_| std::fs::rename(&tmp, dir.join(FILE)))
            .map_err(|e| format!("Could not save the settings: {e}"))
    }

    pub fn check(&self) -> Result<(), String> {
        if !(5..=1440).contains(&self.ask_min) {
            return Err("Ask each node: every 5 to 1440 minutes".into());
        }
        // a node counts as silent only after questions went unanswered: there must be time for some
        let least = 20.max(self.ask_min * 3);
        if !(least..=1440.max(least)).contains(&self.silent_min) {
            return Err(format!("Silent for: {least} to {} minutes (three times how often a node is asked, or more)", 1440.max(least)));
        }
        if self.ping_min > 60 {
            return Err("Ping mobile nodes: every 1 to 60 minutes, or 0 for never".into());
        }
        if !(5..=80).contains(&self.batt_pct) {
            return Err("Battery below: 5 to 80%".into());
        }
        if !(5..=40).contains(&self.noise_db) {
            return Err("Noise above the usual: 5 to 40 dB".into());
        }
        if !["system", "light", "dark"].contains(&self.theme.as_str()) {
            return Err("Appearance: system, light or dark".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kept_and_forgiving() {
        let d = std::env::temp_dir().join(format!("rlm-set-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        assert_eq!(Settings::load(&d), Settings::default(), "no file yet");
        let s = Settings { silent_min: 45, gateway: Some(Target::Ble { address: "AA".into() }), ..Default::default() };
        s.save(&d).unwrap();
        assert_eq!(Settings::load(&d), s);
        std::fs::write(d.join(FILE), r#"{"batt_pct": 35, "from_a_newer_version": 1}"#).unwrap();
        assert_eq!(Settings::load(&d), Settings { batt_pct: 35, ..Default::default() });
        std::fs::write(d.join(FILE), "{half a fi").unwrap();
        assert_eq!(Settings::load(&d), Settings::default());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn limits() {
        let d = Settings::default();
        assert!(d.check().is_ok());
        assert!(Settings { silent_min: 5, ..d.clone() }.check().is_err());
        assert!(Settings { ask_min: 4, ..d.clone() }.check().is_err());
        assert!(Settings { ask_min: 60, ..d.clone() }.check().is_err(), "silent after 30 minutes, asked every 60");
        assert!(Settings { ask_min: 60, silent_min: 180, ..d.clone() }.check().is_ok());
        assert!(Settings { ping_min: 1, ..d.clone() }.check().is_ok());
        assert!(Settings { ping_min: 61, ..d.clone() }.check().is_err());
        assert!(Settings { batt_pct: 95, ..d.clone() }.check().is_err());
        assert!(Settings { noise_db: 1, ..d.clone() }.check().is_err());
        assert!(Settings { theme: "dark".into(), ..d.clone() }.check().is_ok());
        assert!(Settings { theme: "pink".into(), ..d }.check().is_err());
    }
}
