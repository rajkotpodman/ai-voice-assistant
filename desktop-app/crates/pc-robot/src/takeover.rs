//! Amber Takeover Halo & Instant User Override guard (inspired by CursorTouch/Windows-MCP).
//!
//! - Shows a subtle amber border glow overlay around the screen edges with a 3-second
//!   consent countdown whenever the AI takes control of L1-L4 mouse/keyboard actions.
//! - Monitors real physical mouse movement and key presses: if the user grabs the mouse
//!   or taps a key while the AI is acting, control immediately pauses and returns
//!   `USER_CONTROL` without needing `Ctrl+Shift+X`.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DEFAULT_COUNTDOWN_SECS: u64 = 3;
const MOUSE_OVERRIDE_THRESHOLD_PX: i32 = 12;
const SYNTHETIC_GRACE_MS: u64 = 280;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TakeoverState {
    Idle,
    Countdown,
    AiActive,
    UserControl,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TakeoverStatus {
    pub state: TakeoverState,
    pub halo_visible: bool,
    pub countdown_remaining_ms: u64,
    pub last_reason: String,
    pub current_action: Option<String>,
    pub override_count: u64,
}

#[derive(Debug)]
struct InnerMeta {
    last_reason: String,
    current_action: Option<String>,
}

#[derive(Debug)]
pub struct AmberTakeoverController {
    state_code: AtomicI32, // 0=Idle, 1=Countdown, 2=AiActive, 3=UserControl
    halo_visible: AtomicBool,
    countdown_end_ms: AtomicU64,
    synthetic_grace_until_ms: AtomicU64,
    last_cursor_x: AtomicI32,
    last_cursor_y: AtomicI32,
    has_cursor_anchor: AtomicBool,
    override_count: AtomicU64,
    monitor_started: AtomicBool,
    meta: Mutex<InnerMeta>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn code_to_state(code: i32) -> TakeoverState {
    match code {
        1 => TakeoverState::Countdown,
        2 => TakeoverState::AiActive,
        3 => TakeoverState::UserControl,
        _ => TakeoverState::Idle,
    }
}

impl AmberTakeoverController {
    pub fn new() -> Self {
        Self {
            state_code: AtomicI32::new(0),
            halo_visible: AtomicBool::new(false),
            countdown_end_ms: AtomicU64::new(0),
            synthetic_grace_until_ms: AtomicU64::new(0),
            last_cursor_x: AtomicI32::new(0),
            last_cursor_y: AtomicI32::new(0),
            has_cursor_anchor: AtomicBool::new(false),
            override_count: AtomicU64::new(0),
            monitor_started: AtomicBool::new(false),
            meta: Mutex::new(InnerMeta {
                last_reason: "Ready".to_string(),
                current_action: None,
            }),
        }
    }

    pub fn state(&self) -> TakeoverState {
        code_to_state(self.state_code.load(Ordering::SeqCst))
    }

    pub fn is_user_control(&self) -> bool {
        self.state() == TakeoverState::UserControl
    }

    pub fn status(&self) -> TakeoverStatus {
        let state = self.state();
        let end = self.countdown_end_ms.load(Ordering::SeqCst);
        let remaining = if state == TakeoverState::Countdown {
            end.saturating_sub(now_ms())
        } else {
            0
        };
        let meta = self.meta.lock().unwrap_or_else(|e| e.into_inner());
        TakeoverStatus {
            state,
            halo_visible: self.halo_visible.load(Ordering::SeqCst),
            countdown_remaining_ms: remaining,
            last_reason: meta.last_reason.clone(),
            current_action: meta.current_action.clone(),
            override_count: self.override_count.load(Ordering::SeqCst),
        }
    }

    /// Begin amber halo countdown before AI takes over mouse/keyboard.
    pub fn start_countdown(&self, action_label: &str, countdown_secs: u64) -> TakeoverStatus {
        let end = now_ms().saturating_add(countdown_secs.saturating_mul(1000));
        self.countdown_end_ms.store(end, Ordering::SeqCst);
        self.state_code.store(1, Ordering::SeqCst);
        self.halo_visible.store(true, Ordering::SeqCst);
        self.anchor_current_cursor();
        if let Ok(mut m) = self.meta.lock() {
            m.current_action = Some(action_label.to_string());
            m.last_reason = format!("AI requesting control ({countdown_secs}s countdown)");
        }
        self.ensure_overlay_sync();
        self.status()
    }

    /// Enter active AI control state (checks first whether user already took control).
    pub fn begin_ai_action(&self, action_label: &str) -> Result<(), String> {
        if self.is_user_control() {
            return Err("USER_CONTROL".to_string());
        }
        if self.poll_physical_override() {
            return Err("USER_CONTROL".to_string());
        }
        self.state_code.store(2, Ordering::SeqCst);
        self.halo_visible.store(true, Ordering::SeqCst);
        self.mark_synthetic_input();
        self.anchor_current_cursor();
        if let Ok(mut m) = self.meta.lock() {
            m.current_action = Some(action_label.to_string());
            m.last_reason = format!("AI controlling: {action_label}");
        }
        self.ensure_overlay_sync();
        Ok(())
    }

    /// Mark an upcoming/recent synthetic input event so the override monitor ignores AI's own actions.
    pub fn mark_synthetic_input(&self) {
        self.synthetic_grace_until_ms
            .store(now_ms().saturating_add(SYNTHETIC_GRACE_MS), Ordering::SeqCst);
    }

    /// Update the expected cursor coordinates after an AI move/click.
    pub fn set_expected_cursor(&self, x: i32, y: i32) {
        self.last_cursor_x.store(x, Ordering::SeqCst);
        self.last_cursor_y.store(y, Ordering::SeqCst);
        self.has_cursor_anchor.store(true, Ordering::SeqCst);
        self.mark_synthetic_input();
    }

    /// Complete an AI action gracefully and hide the amber halo if still in AI_ACTIVE.
    pub fn finish_ai_action(&self) {
        if self.state() == TakeoverState::AiActive || self.state() == TakeoverState::Countdown {
            self.state_code.store(0, Ordering::SeqCst);
            self.halo_visible.store(false, Ordering::SeqCst);
            if let Ok(mut m) = self.meta.lock() {
                m.current_action = None;
                m.last_reason = "Action complete".to_string();
            }
            self.ensure_overlay_sync();
        }
    }

    /// Trigger immediate USER_CONTROL override (physical mouse move, key press, or UI/API signal).
    pub fn trigger_user_override(&self, reason: &str) -> TakeoverStatus {
        self.state_code.store(3, Ordering::SeqCst);
        self.halo_visible.store(false, Ordering::SeqCst);
        self.override_count.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut m) = self.meta.lock() {
            m.current_action = None;
            m.last_reason = format!("USER_CONTROL: {reason}");
        }
        self.ensure_overlay_sync();
        self.status()
    }

    /// Reset back to IDLE so the user can allow the AI to resume.
    pub fn reset(&self) -> TakeoverStatus {
        self.state_code.store(0, Ordering::SeqCst);
        self.halo_visible.store(false, Ordering::SeqCst);
        self.countdown_end_ms.store(0, Ordering::SeqCst);
        self.has_cursor_anchor.store(false, Ordering::SeqCst);
        if let Ok(mut m) = self.meta.lock() {
            m.current_action = None;
            m.last_reason = "Reset to ready".to_string();
        }
        self.ensure_overlay_sync();
        self.status()
    }

    /// Check physical mouse/keyboard input right now; returns true if user took control.
    pub fn poll_physical_override(&self) -> bool {
        let state = self.state();
        if state != TakeoverState::Countdown && state != TakeoverState::AiActive {
            return false;
        }
        if now_ms() <= self.synthetic_grace_until_ms.load(Ordering::SeqCst) {
            return false;
        }
        #[cfg(windows)]
        {
            if let Some((cx, cy)) = current_cursor_pos() {
                if self.has_cursor_anchor.load(Ordering::SeqCst) {
                    let dx = (cx - self.last_cursor_x.load(Ordering::SeqCst)).abs();
                    let dy = (cy - self.last_cursor_y.load(Ordering::SeqCst)).abs();
                    if dx > MOUSE_OVERRIDE_THRESHOLD_PX || dy > MOUSE_OVERRIDE_THRESHOLD_PX {
                        self.trigger_user_override("Physical mouse movement detected");
                        return true;
                    }
                } else {
                    self.last_cursor_x.store(cx, Ordering::SeqCst);
                    self.last_cursor_y.store(cy, Ordering::SeqCst);
                    self.has_cursor_anchor.store(true, Ordering::SeqCst);
                }
            }
            if any_physical_key_pressed() {
                self.trigger_user_override("Physical key press detected");
                return true;
            }
        }
        false
    }

    fn anchor_current_cursor(&self) {
        #[cfg(windows)]
        {
            if let Some((cx, cy)) = current_cursor_pos() {
                self.last_cursor_x.store(cx, Ordering::SeqCst);
                self.last_cursor_y.store(cy, Ordering::SeqCst);
                self.has_cursor_anchor.store(true, Ordering::SeqCst);
            }
        }
    }

    /// Start background monitor polling physical mouse/keyboard input while halo is active.
    pub fn start_override_monitor(self: &Arc<Self>) {
        if self.monitor_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let ctrl = Arc::clone(self);
        std::thread::Builder::new()
            .name("pc-robot-takeover-monitor".to_string())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_millis(40));
                let st = ctrl.state();
                if st == TakeoverState::Countdown || st == TakeoverState::AiActive {
                    let _ = ctrl.poll_physical_override();
                    if st == TakeoverState::Countdown
                        && now_ms() >= ctrl.countdown_end_ms.load(Ordering::SeqCst)
                    {
                        ctrl.state_code.store(2, Ordering::SeqCst);
                        if let Ok(mut m) = ctrl.meta.lock() {
                            m.last_reason = "Countdown finished; AI control active".to_string();
                        }
                    }
                }
            })
            .ok();
    }

    /// On Windows, sync the lightweight click-through amber border overlay window.
    fn ensure_overlay_sync(&self) {
        #[cfg(windows)]
        {
            let visible = self.halo_visible.load(Ordering::SeqCst);
            let _ = std::thread::Builder::new()
                .name("pc-robot-amber-halo".to_string())
                .spawn(move || {
                    sync_windows_amber_overlay(visible);
                });
        }
    }
}

impl Default for AmberTakeoverController {
    fn default() -> Self {
        Self::new()
    }
}

pub fn global_takeover() -> &'static Arc<AmberTakeoverController> {
    static INSTANCE: OnceLock<Arc<AmberTakeoverController>> = OnceLock::new();
    INSTANCE.get_or_init(|| Arc::new(AmberTakeoverController::new()))
}

#[cfg(windows)]
fn current_cursor_pos() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    unsafe {
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_ok() {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }
}

#[cfg(windows)]
fn any_physical_key_pressed() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    unsafe {
        // Check alphanumeric, Escape, Space, Tab, Enter, arrows, and mouse buttons.
        for vk in [
            0x01i32, 0x02, 0x08, 0x09, 0x0D, 0x1B, 0x20, 0x25, 0x26, 0x27, 0x28,
        ]
        .into_iter()
        .chain(0x30..=0x39)
        .chain(0x41..=0x5A)
        {
            if (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 {
                return true;
            }
        }
        false
    }
}

#[cfg(windows)]
fn sync_windows_amber_overlay(show: bool) {
    use windows::core::w;
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, CreatePen, CreateSolidBrush, DeleteObject, EndPaint, FillRect, SelectObject,
        PS_SOLID, PAINTSTRUCT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, FindWindowW, GetSystemMetrics, RegisterClassW,
        SetLayeredWindowAttributes, SetWindowPos, ShowWindow, HWND_TOPMOST, LWA_COLORKEY,
        SM_CXSCREEN, SM_CYSCREEN, SWP_NOACTIVATE, SW_HIDE, SW_SHOWNOACTIVATE, WM_PAINT,
        WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        WS_EX_TRANSPARENT, WS_POPUP,
    };

    const OVERLAY_CLASS: &str = "SpeakoFlowAmberHalo";

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_PAINT {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(hwnd, &mut ps);
            let sw = GetSystemMetrics(SM_CXSCREEN);
            let sh = GetSystemMetrics(SM_CYSCREEN);
            let transparent_key = COLORREF(0x00010101);
            let bg = CreateSolidBrush(transparent_key);
            let rect = windows::Win32::Foundation::RECT {
                left: 0,
                top: 0,
                right: sw,
                bottom: sh,
            };
            FillRect(hdc, &rect, bg);
            let _ = DeleteObject(bg.into());

            // Paint subtle 8px amber glow frame along all four monitor edges.
            let amber = COLORREF(0x000B9EF5); // RGB(245, 158, 11) in BGR
            let pen = CreatePen(PS_SOLID, 14, amber);
            let old_pen = SelectObject(hdc, pen.into());
            let _ = windows::Win32::Graphics::Gdi::MoveToEx(hdc, 0, 0, None);
            let _ = windows::Win32::Graphics::Gdi::LineTo(hdc, sw, 0);
            let _ = windows::Win32::Graphics::Gdi::LineTo(hdc, sw, sh);
            let _ = windows::Win32::Graphics::Gdi::LineTo(hdc, 0, sh);
            let _ = windows::Win32::Graphics::Gdi::LineTo(hdc, 0, 0);
            SelectObject(hdc, old_pen);
            let _ = DeleteObject(pen.into());

            let _ = EndPaint(hwnd, &ps);
            return LRESULT(0);
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    unsafe {
        if let Ok(existing) = FindWindowW(w!("SpeakoFlowAmberHalo"), None) {
            if !existing.0.is_null() {
                let _ = ShowWindow(existing, if show { SW_SHOWNOACTIVATE } else { SW_HIDE });
                return;
            }
        }
        if !show {
            return;
        }
        let hinst = GetModuleHandleW(None).unwrap_or_default();
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinst.into(),
            lpszClassName: w!("SpeakoFlowAmberHalo"),
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);
        let sw = GetSystemMetrics(SM_CXSCREEN);
        let sh = GetSystemMetrics(SM_CYSCREEN);
        let ex_style =
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        if let Ok(hwnd) = CreateWindowExW(
            ex_style,
            w!("SpeakoFlowAmberHalo"),
            w!(OVERLAY_CLASS),
            WS_POPUP,
            0,
            0,
            sw,
            sh,
            None,
            None,
            Some(hinst.into()),
            None,
        ) {
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0x00010101), 220, LWA_COLORKEY);
            let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, sw, sh, SWP_NOACTIVATE);
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takeover_override_transitions_cleanly() {
        let ctrl = AmberTakeoverController::new();
        assert_eq!(ctrl.state(), TakeoverState::Idle);
        let st = ctrl.start_countdown("click Submit", 3);
        assert_eq!(st.state, TakeoverState::Countdown);
        assert!(st.halo_visible);
        let ov = ctrl.trigger_user_override("mouse moved");
        assert_eq!(ov.state, TakeoverState::UserControl);
        assert!(!ov.halo_visible);
        assert_eq!(ov.override_count, 1);
        assert_eq!(ctrl.begin_ai_action("click Submit"), Err("USER_CONTROL".into()));
        let reset = ctrl.reset();
        assert_eq!(reset.state, TakeoverState::Idle);
    }
}
