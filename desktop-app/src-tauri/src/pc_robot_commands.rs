//! Tauri command & Kill-Switch bridge into `pc_robot` while preserving all SpeakoFlow voice features.

use once_cell::sync::Lazy;
use pc_robot::{
    capture_browser_dom, capture_uia_snapshot, execute_action, global_kill_switch, global_takeover,
    ActionRequest, ActionResult, AuditEntry, AuditLogger, BrowserDomSnapshot, CapturedFrame,
    ScreenPerceptionConfig, ScreenPerceptionEngine, SkillCandidate, SkillsStore, TakeoverStatus,
    UiaSnapshot, VoiceSkill,
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{Emitter, Manager};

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

pub fn start_takeover_monitor() {
    global_takeover().start_override_monitor();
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
pub fn pc_robot_minimize_to_avatar(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
    }
    if let Some(hud_win) = app.get_webview_window("floating-hud") {
        let _ = hud_win.hide();
    }
    if let Some(avatar_win) = app.get_webview_window("avatar") {
        let _ = avatar_win.unminimize();
        avatar_win.show().map_err(|e| e.to_string())?;
        let _ = avatar_win.set_always_on_top(true);
        return Ok(());
    }
    Err("Avatar overlay window not found".to_string())
}

#[tauri::command]
pub fn pc_robot_restore_main_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(avatar_win) = app.get_webview_window("avatar") {
        let _ = avatar_win.hide();
    }
    crate::show_main_window(&app);
    Ok(())
}

#[tauri::command]
pub fn pc_robot_show_avatar(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(avatar_win) = app.get_webview_window("avatar") {
        let _ = avatar_win.unminimize();
        avatar_win.show().map_err(|e| e.to_string())?;
        let _ = avatar_win.set_always_on_top(true);
        return Ok(());
    }
    Err("Avatar overlay window not found".to_string())
}

#[tauri::command]
pub fn pc_robot_emit_avatar_state(app: tauri::AppHandle, state: String) -> Result<(), String> {
    app.emit("pc-robot-avatar-state", state)
        .map_err(|e| e.to_string())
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

#[tauri::command]
pub fn pc_robot_takeover_status() -> TakeoverStatus {
    global_takeover().status()
}

#[tauri::command]
pub fn pc_robot_start_takeover(action_label: String, countdown_secs: Option<u64>) -> TakeoverStatus {
    global_takeover().start_countdown(&action_label, countdown_secs.unwrap_or(3))
}

#[tauri::command]
pub fn pc_robot_user_override(reason: Option<String>) -> TakeoverStatus {
    global_takeover().trigger_user_override(reason.as_deref().unwrap_or("User reclaimed control"))
}

#[tauri::command]
pub fn pc_robot_reset_takeover() -> TakeoverStatus {
    global_takeover().reset()
}

#[tauri::command]
pub fn pc_robot_browser_dom(max_elements: Option<usize>) -> Result<BrowserDomSnapshot, String> {
    capture_browser_dom(max_elements.unwrap_or(100)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pc_robot_list_skills() -> Vec<VoiceSkill> {
    SkillsStore::default_workspace_store().list()
}

#[tauri::command]
pub fn pc_robot_save_skill(
    name: String,
    description: Option<String>,
    trigger_phrases: Option<Vec<String>>,
    actions: Vec<ActionRequest>,
) -> Result<VoiceSkill, String> {
    SkillsStore::default_workspace_store().save_skill(
        &name,
        description.as_deref().unwrap_or(""),
        trigger_phrases.unwrap_or_default(),
        actions,
    )
}

#[tauri::command]
pub fn pc_robot_delete_skill(slug_or_name: String) -> Result<bool, String> {
    SkillsStore::default_workspace_store().delete_skill(&slug_or_name)
}

#[tauri::command]
pub fn pc_robot_skill_candidates() -> Result<Vec<SkillCandidate>, String> {
    let entries = AuditLogger::default_workspace_logger()
        .read_entries(200)
        .map_err(|e| e.to_string())?;
    Ok(SkillsStore::compile_candidates(&entries, 2))
}

#[tauri::command]
pub fn pc_robot_run_skill(slug_or_name: String) -> Result<Vec<ActionResult>, String> {
    let store = SkillsStore::default_workspace_store();
    let target = SkillsStore::slugify(&slug_or_name);
    let skill = store
        .list()
        .into_iter()
        .find(|s| s.slug == target || s.name.eq_ignore_ascii_case(slug_or_name.trim()))
        .ok_or_else(|| format!("Skill not found: {slug_or_name}"))?;
    let results = pc_robot_replay_workflow(skill.actions)?;
    store.increment_run_count(&skill.slug);
    Ok(results)
}
