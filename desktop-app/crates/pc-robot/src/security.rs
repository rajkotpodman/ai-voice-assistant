use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub timestamp_utc: String,
    pub level: String,
    pub target: String,
    pub success: bool,
    pub detail: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone)]
pub struct AuditLogger {
    log_path: PathBuf,
}

impl AuditLogger {
    pub fn new(log_path: impl AsRef<Path>) -> Self {
        Self {
            log_path: log_path.as_ref().to_path_buf(),
        }
    }

    pub fn default_workspace_logger() -> Self {
        Self::new(PathBuf::from("logs").join("actions.jsonl"))
    }

    pub fn log_path(&self) -> &Path {
        &self.log_path
    }

    pub fn record(
        &self,
        level: &str,
        target: &str,
        success: bool,
        detail: impl Into<String>,
        duration_ms: u64,
    ) -> std::io::Result<()> {
        if let Some(parent) = self.log_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let entry = AuditEntry {
            timestamp_utc: Utc::now().to_rfc3339(),
            level: level.to_string(),
            target: target.to_string(),
            success,
            detail: detail.into(),
            duration_ms,
        };
        let line = serde_json::to_string(&entry)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log_path)?;
        writeln!(file, "{line}")?;
        file.flush()?;
        Ok(())
    }

    pub fn read_entries(&self, limit: usize) -> std::io::Result<Vec<AuditEntry>> {
        if !self.log_path.exists() {
            return Ok(Vec::new());
        }
        let content = fs::read_to_string(&self.log_path)?;
        let mut entries: Vec<AuditEntry> = content
            .lines()
            .filter_map(|line| serde_json::from_str::<AuditEntry>(line.trim()).ok())
            .collect();
        if entries.len() > limit {
            entries = entries.split_off(entries.len() - limit);
        }
        entries.reverse();
        Ok(entries)
    }
}

/// Global hardware Kill Switch (`Ctrl+Shift+X`) guarding all AI PC actions.
#[derive(Debug)]
pub struct KillSwitch {
    halted: AtomicBool,
    listener_started: AtomicBool,
}

impl KillSwitch {
    pub const fn new() -> Self {
        Self {
            halted: AtomicBool::new(false),
            listener_started: AtomicBool::new(false),
        }
    }

    pub fn is_halted(&self) -> bool {
        self.halted.load(Ordering::SeqCst)
    }

    pub fn trigger(&self) {
        self.halted.store(true, Ordering::SeqCst);
    }

    pub fn reset(&self) {
        self.halted.store(false, Ordering::SeqCst);
    }

    /// Register global Windows hotkey `Ctrl+Shift+X` (`VK_X = 0x58`) on a background thread.
    #[cfg(windows)]
    pub fn start_global_hotkey_listener(self: &Arc<Self>) {
        if self.listener_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let ks = Arc::clone(self);
        std::thread::Builder::new()
            .name("pc-robot-kill-switch".to_string())
            .spawn(move || unsafe {
                use windows::Win32::UI::Input::KeyboardAndMouse::{
                    RegisterHotKey, UnregisterHotKey, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT,
                };
                use windows::Win32::UI::WindowsAndMessaging::{
                    GetMessageW, MSG, WM_HOTKEY,
                };

                const KILL_HOTKEY_ID: i32 = 0x4B53; // "KS"
                const VK_X: u32 = 0x58;
                let _ = RegisterHotKey(
                    None,
                    KILL_HOTKEY_ID,
                    MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT,
                    VK_X,
                );

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    if msg.message == WM_HOTKEY && msg.wParam.0 as i32 == KILL_HOTKEY_ID {
                        ks.trigger();
                    }
                }
                let _ = UnregisterHotKey(None, KILL_HOTKEY_ID);
            })
            .ok();
    }

    #[cfg(not(windows))]
    pub fn start_global_hotkey_listener(self: &Arc<Self>) {
        self.listener_started.store(true, Ordering::SeqCst);
    }
}

pub fn global_kill_switch() -> &'static Arc<KillSwitch> {
    static INSTANCE: OnceLock<Arc<KillSwitch>> = OnceLock::new();
    INSTANCE.get_or_init(|| Arc::new(KillSwitch::new()))
}
