//! Tauri command & Kill-Switch bridge into `pc_robot` while preserving all SpeakoFlow voice features.

use once_cell::sync::Lazy;
use pc_robot::{
    capture_uia_snapshot, execute_action, global_kill_switch, ActionRequest, ActionResult,
    AuditEntry, AuditLogger, CapturedFrame, ScreenPerceptionConfig, ScreenPerceptionEngine,
    UiaSnapshot,
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

static SCREEN_ENGINE: Lazy<Mutex<ScreenPerceptionEngine>> =
    Lazy::new(|| Mutex::new(ScreenPerceptionEngine::new(ScreenPerceptionConfig::default())));

static SCREEN_WATCHING: AtomicBool = AtomicBool::new(true);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ByoAssistantSettings {
    pub has_gemini_key: bool,
    pub has_groq_key: bool,
    pub ollama_url: String,
    pub kokoro_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ByoAssistantSaveInput {
    pub gemini_api_key: String,
    pub groq_api_key: String,
    pub ollama_url: String,
    pub kokoro_url: String,
}

fn non_secret_settings_path() -> PathBuf {
    let base = dirs_or_home().join(".ai-voice-assistant");
    base.join("assistant_urls.json")
}

fn dirs_or_home() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn start_kill_switch_hotkey() {
    global_kill_switch().start_global_hotkey_listener();
}

pub fn start_http_bridge() {
    crate::pc_robot_bridge::start_http_bridge();
}

#[tauri::command]
pub fn pc_robot_capture_screen_if_changed() -> Result<Option<CapturedFrame>, String> {
    if !SCREEN_WATCHING.load(Ordering::SeqCst) {
        return Ok(None);
    }
    let mut engine = SCREEN_ENGINE
        .lock()
        .map_err(|e| format!("Screen engine lock poisoned: {e}"))?;
    engine.capture_if_changed().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pc_robot_set_screen_watching(enabled: bool) -> bool {
    SCREEN_WATCHING.store(enabled, Ordering::SeqCst);
    enabled
}

#[tauri::command]
pub fn pc_robot_get_screen_watching() -> bool {
    SCREEN_WATCHING.load(Ordering::SeqCst)
}

#[tauri::command]
pub fn pc_robot_uia_snapshot(max_elements: Option<usize>) -> Result<UiaSnapshot, String> {
    capture_uia_snapshot(max_elements.unwrap_or(80)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pc_robot_execute_action(request: ActionRequest) -> Result<ActionResult, String> {
    let logger = AuditLogger::default_workspace_logger();
    execute_action(&request, &logger, None).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pc_robot_read_audit_log(limit: Option<usize>) -> Result<Vec<AuditEntry>, String> {
    let logger = AuditLogger::default_workspace_logger();
    logger
        .read_entries(limit.unwrap_or(100))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pc_robot_replay_workflow(actions: Vec<ActionRequest>) -> Result<Vec<ActionResult>, String> {
    let logger = AuditLogger::default_workspace_logger();
    let mut results = Vec::with_capacity(actions.len());
    for req in &actions {
        if matches!(req, ActionRequest::RawClick { .. }) {
            return Err("Replay Workflow only permits L0-L3 semantic actions.".to_string());
        }
        let res = execute_action(req, &logger, None).map_err(|e| e.to_string())?;
        results.push(res);
    }
    Ok(results)
}

#[tauri::command]
pub fn pc_robot_save_byo_settings(input: ByoAssistantSaveInput) -> Result<ByoAssistantSettings, String> {
    // Store API keys exclusively in OS keychain (Windows Credential Manager); never in plain files
    #[cfg(windows)]
    {
        if !input.gemini_api_key.trim().is_empty() {
            let entry = keyring::Entry::new("ai-voice-assistant", "gemini_api_key")
                .map_err(|e| e.to_string())?;
            entry
                .set_password(input.gemini_api_key.trim())
                .map_err(|e| e.to_string())?;
        }
        if !input.groq_api_key.trim().is_empty() {
            let entry = keyring::Entry::new("ai-voice-assistant", "groq_api_key")
                .map_err(|e| e.to_string())?;
            entry
                .set_password(input.groq_api_key.trim())
                .map_err(|e| e.to_string())?;
        }
    }

    let path = non_secret_settings_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let urls_json = serde_json::json!({
        "ollama_url": input.ollama_url.trim(),
        "kokoro_url": input.kokoro_url.trim(),
    });
    std::fs::write(&path, serde_json::to_string_pretty(&urls_json).unwrap())
        .map_err(|e| e.to_string())?;

    pc_robot_load_byo_settings()
}

#[tauri::command]
pub fn pc_robot_load_byo_settings() -> Result<ByoAssistantSettings, String> {
    let mut has_gemini_key = false;
    let mut has_groq_key = false;

    #[cfg(windows)]
    {
        if let Ok(e) = keyring::Entry::new("ai-voice-assistant", "gemini_api_key") {
            has_gemini_key = e.get_password().map(|v| !v.is_empty()).unwrap_or(false);
        }
        if let Ok(e) = keyring::Entry::new("ai-voice-assistant", "groq_api_key") {
            has_groq_key = e.get_password().map(|v| !v.is_empty()).unwrap_or(false);
        }
    }

    let path = non_secret_settings_path();
    let mut ollama_url = "http://localhost:11434/v1".to_string();
    let mut kokoro_url = "http://localhost:8880/v1".to_string();
    if path.exists() {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(u) = val.get("ollama_url").and_then(|v| v.as_str()) {
                    if !u.is_empty() {
                        ollama_url = u.to_string();
                    }
                }
                if let Some(u) = val.get("kokoro_url").and_then(|v| v.as_str()) {
                    if !u.is_empty() {
                        kokoro_url = u.to_string();
                    }
                }
            }
        }
    }

    Ok(ByoAssistantSettings {
        has_gemini_key,
        has_groq_key,
        ollama_url,
        kokoro_url,
    })
}

#[tauri::command]
pub fn pc_robot_minimize_to_tray(window: tauri::Window) -> Result<(), String> {
    window.hide().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pc_robot_kill_switch_status() -> bool {
    global_kill_switch().is_halted()
}

#[tauri::command]
pub fn pc_robot_trigger_kill_switch() {
    global_kill_switch().trigger();
}

#[tauri::command]
pub fn pc_robot_reset_kill_switch() {
    global_kill_switch().reset();
}
