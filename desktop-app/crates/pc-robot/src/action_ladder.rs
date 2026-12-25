use crate::security::{global_kill_switch, AuditLogger, KillSwitch};
use serde::{Deserialize, Serialize};
use std::process::Command;
use std::sync::Arc;
use std::time::Instant;
use thiserror::Error;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum ActionLevel {
    L0,
    L1,
    L2,
    L3,
    L4,
}

impl ActionLevel {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::L0 => "L0",
            Self::L1 => "L1",
            Self::L2 => "L2",
            Self::L3 => "L3",
            Self::L4 => "L4",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ActionRequest {
    /// L0: Direct OS/CLI command launcher
    CliCommand {
        command: String,
        #[serde(default)]
        explicit_approval: bool,
    },
    /// L1: Windows UIA semantic click by element name & optional window title
    UiaClick {
        element_name: String,
        #[serde(default)]
        window_title: Option<String>,
    },
    /// L2: Keyboard shortcut (e.g., ["Ctrl", "Shift", "P"] or ["Enter"])
    Shortcut { keys: Vec<String> },
    /// L3: Unicode clipboard paste (English, Hindi, Gujarati, etc.)
    UnicodePaste { text: String },
    /// L4: Raw mouse click fallback (SendInput)
    RawClick {
        x: i32,
        y: i32,
        #[serde(default)]
        right_button: bool,
        #[serde(default)]
        double_click: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActionResult {
    pub level: ActionLevel,
    pub target: String,
    pub success: bool,
    pub detail: String,
}

#[derive(Debug, Error)]
pub enum ActionError {
    #[error("Emergency Stop active (Ctrl+Shift+X Kill Switch triggered)")]
    KilledByEmergencyStop,
    #[error("USER_CONTROL")]
    UserControlOverride,
    #[error("Destructive command blocked without explicit approval: {0}")]
    DestructiveCommandBlocked(String),
    #[error("Action failed: {0}")]
    ExecutionFailed(String),
}

const DESTRUCTIVE_PATTERNS: &[&str] = &[
    "format ",
    "format.com",
    "rmdir /s",
    "rd /s",
    "del /s /q",
    "del /f /s /q",
    "erase /s",
    "shutdown",
    "diskpart",
    "bcdedit",
    "cipher /w",
    "remove-item -recurse",
    "rm -rf",
];

pub fn is_destructive_command(command: &str) -> bool {
    let lower = command.trim().to_ascii_lowercase();
    DESTRUCTIVE_PATTERNS.iter().any(|pat| lower.contains(pat))
        || lower == "format"
        || lower.starts_with("format ")
}

/// Encode a UTF-8 string (English, Hindi, Gujarati, etc.) as null-terminated UTF-16 for CF_UNICODETEXT.
pub fn encode_utf16_null(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn execute_action(
    request: &ActionRequest,
    logger: &AuditLogger,
    kill_switch: Option<&Arc<KillSwitch>>,
) -> Result<ActionResult, ActionError> {
    let ks = kill_switch.unwrap_or_else(|| global_kill_switch());
    let start = Instant::now();

    let (level, target) = match request {
        ActionRequest::CliCommand { command, .. } => (ActionLevel::L0, command.clone()),
        ActionRequest::UiaClick {
            element_name,
            window_title,
        } => (
            ActionLevel::L1,
            format!(
                "{}::{}",
                window_title.as_deref().unwrap_or("*"),
                element_name
            ),
        ),
        ActionRequest::Shortcut { keys } => (ActionLevel::L2, keys.join("+")),
        ActionRequest::UnicodePaste { text } => {
            let preview: String = text.chars().take(32).collect();
            (ActionLevel::L3, format!("paste({preview})"))
        }
        ActionRequest::RawClick { x, y, .. } => (ActionLevel::L4, format!("({x},{y})")),
    };

    if ks.is_halted() {
        let err = ActionError::KilledByEmergencyStop;
        let _ = logger.record(
            level.as_str(),
            &target,
            false,
            err.to_string(),
            start.elapsed().as_millis() as u64,
        );
        return Err(err);
    }

    let is_gui_action = matches!(
        request,
        ActionRequest::UiaClick { .. }
            | ActionRequest::Shortcut { .. }
            | ActionRequest::UnicodePaste { .. }
            | ActionRequest::RawClick { .. }
    );
    if is_gui_action {
        let takeover = crate::takeover::global_takeover();
        if takeover.begin_ai_action(&target).is_err() {
            let err = ActionError::UserControlOverride;
            let _ = logger.record(
                level.as_str(),
                &target,
                false,
                "USER_CONTROL: paused because user took physical control",
                start.elapsed().as_millis() as u64,
            );
            return Err(err);
        }
        if let ActionRequest::RawClick { x, y, .. } = request {
            takeover.set_expected_cursor(*x, *y);
        }
    }

    let exec_res: Result<String, ActionError> = match request {
        ActionRequest::CliCommand {
            command,
            explicit_approval,
        } => run_l0_cli(command, *explicit_approval),
        ActionRequest::UiaClick {
            element_name,
            window_title,
        } => run_l1_uia_click(element_name, window_title.as_deref()),
        ActionRequest::Shortcut { keys } => run_l2_shortcut(keys),
        ActionRequest::UnicodePaste { text } => run_l3_unicode_paste(text),
        ActionRequest::RawClick {
            x,
            y,
            right_button,
            double_click,
        } => run_l4_raw_click(*x, *y, *right_button, *double_click),
    };

    if is_gui_action {
        let takeover = crate::takeover::global_takeover();
        let override_triggered = takeover.poll_physical_override();
        if override_triggered {
            let err = ActionError::UserControlOverride;
            let _ = logger.record(
                level.as_str(),
                &target,
                false,
                "USER_CONTROL: physical mouse/keyboard interrupted action",
                start.elapsed().as_millis() as u64,
            );
            return Err(err);
        }
        takeover.finish_ai_action();
    }

    let elapsed = start.elapsed().as_millis() as u64;
    match exec_res {
        Ok(detail) => {
            let _ = logger.record(level.as_str(), &target, true, &detail, elapsed);
            Ok(ActionResult {
                level,
                target,
                success: true,
                detail,
            })
        }
        Err(err) => {
            let _ = logger.record(level.as_str(), &target, false, err.to_string(), elapsed);
            Err(err)
        }
    }
}

fn run_l0_cli(command: &str, explicit_approval: bool) -> Result<String, ActionError> {
    if is_destructive_command(command) && !explicit_approval {
        return Err(ActionError::DestructiveCommandBlocked(command.to_string()));
    }
    #[cfg(windows)]
    let output = Command::new("cmd")
        .args(["/C", command])
        .output()
        .map_err(|e| ActionError::ExecutionFailed(e.to_string()))?;

    #[cfg(not(windows))]
    let output = Command::new("sh")
        .args(["-c", command])
        .output()
        .map_err(|e| ActionError::ExecutionFailed(e.to_string()))?;

    if output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Ok(if stdout.is_empty() {
            "Command exited 0".to_string()
        } else {
            stdout.chars().take(240).collect()
        })
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(ActionError::ExecutionFailed(format!(
            "exit {:?}: {}",
            output.status.code(),
            stderr
        )))
    }
}

#[cfg(windows)]
fn run_l1_uia_click(element_name: &str, window_title: Option<&str>) -> Result<String, ActionError> {
    use windows::core::Interface;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
        UIA_InvokePatternId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW};

    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return Err(ActionError::ExecutionFailed("No active window".to_string()));
        }

        if let Some(expected_title) = window_title {
            let mut buf = [0u16; 512];
            let n = GetWindowTextW(hwnd, &mut buf);
            let active_title = String::from_utf16_lossy(&buf[..n as usize]);
            if !active_title
                .to_ascii_lowercase()
                .contains(&expected_title.to_ascii_lowercase())
            {
                return Err(ActionError::ExecutionFailed(format!(
                    "Foreground window '{active_title}' does not match '{expected_title}'"
                )));
            }
        }

        let automation: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| ActionError::ExecutionFailed(e.to_string()))?;
        let root = automation
            .ElementFromHandle(hwnd)
            .map_err(|e| ActionError::ExecutionFailed(e.to_string()))?;
        let walker = automation
            .ControlViewWalker()
            .map_err(|e| ActionError::ExecutionFailed(e.to_string()))?;

        let target_lower = element_name.trim().to_ascii_lowercase();
        let mut stack: Vec<(IUIAutomationElement, usize)> = vec![(root, 0)];

        while let Some((el, depth)) = stack.pop() {
            let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
            if name.trim().to_ascii_lowercase() == target_lower {
                if let Ok(pat_unk) = el.GetCurrentPattern(UIA_InvokePatternId) {
                    if let Ok(invoke) = pat_unk.cast::<IUIAutomationInvokePattern>() {
                        if invoke.Invoke().is_ok() {
                            return Ok(format!("UIA Invoke() succeeded for '{element_name}'"));
                        }
                    }
                }
                if let Ok(rect) = el.CurrentBoundingRectangle() {
                    if rect.right > rect.left && rect.bottom > rect.top {
                        let cx = (rect.left + rect.right) / 2;
                        let cy = (rect.top + rect.bottom) / 2;
                        run_l4_raw_click(cx, cy, false, false)?;
                        return Ok(format!(
                            "UIA bounding-rect click at ({cx},{cy}) for '{element_name}'"
                        ));
                    }
                }
            }
            if depth < 6 {
                if let Ok(mut curr) = walker.GetFirstChildElement(&el) {
                    let mut children = vec![curr.clone()];
                    while let Ok(next) = walker.GetNextSiblingElement(&curr) {
                        children.push(next.clone());
                        curr = next;
                        if children.len() >= 48 {
                            break;
                        }
                    }
                    for ch in children.into_iter().rev() {
                        stack.push((ch, depth + 1));
                    }
                }
            }
        }

        Err(ActionError::ExecutionFailed(format!(
            "UIA element '{element_name}' not found"
        )))
    }
}

#[cfg(not(windows))]
fn run_l1_uia_click(_element_name: &str, _window_title: Option<&str>) -> Result<String, ActionError> {
    Err(ActionError::ExecutionFailed("Windows-only".to_string()))
}

#[cfg(windows)]
fn parse_vk(key: &str) -> Result<u16, ActionError> {
    let k = key.trim().to_ascii_uppercase();
    let vk = match k.as_str() {
        "CTRL" | "CONTROL" => 0x11,
        "ALT" | "MENU" => 0x12,
        "SHIFT" => 0x10,
        "WIN" | "LWIN" | "SUPER" => 0x5B,
        "ENTER" | "RETURN" => 0x0D,
        "TAB" => 0x09,
        "ESC" | "ESCAPE" => 0x1B,
        "SPACE" => 0x20,
        "BACKSPACE" | "BACK" => 0x08,
        "DELETE" | "DEL" => 0x2E,
        "UP" => 0x26,
        "DOWN" => 0x28,
        "LEFT" => 0x25,
        "RIGHT" => 0x27,
        _ if k.len() == 1 => {
            let b = k.as_bytes()[0];
            if b.is_ascii_alphanumeric() {
                b as u16
            } else {
                return Err(ActionError::ExecutionFailed(format!("Unsupported key: {key}")));
            }
        }
        _ => return Err(ActionError::ExecutionFailed(format!("Unsupported key: {key}"))),
    };
    Ok(vk)
}

#[cfg(windows)]
fn send_vk_inputs(vks: &[u16], key_up: bool) -> Result<(), ActionError> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VIRTUAL_KEY,
    };

    let flags = if key_up {
        KEYEVENTF_KEYUP
    } else {
        Default::default()
    };

    let inputs: Vec<INPUT> = vks
        .iter()
        .map(|&vk| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    dwFlags: flags,
                    ..Default::default()
                },
            },
        })
        .collect();

    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent != inputs.len() as u32 {
        return Err(ActionError::ExecutionFailed(
            "SendInput failed to inject all key events".to_string(),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn run_l2_shortcut(keys: &[String]) -> Result<String, ActionError> {
    if keys.is_empty() {
        return Err(ActionError::ExecutionFailed("Empty shortcut".to_string()));
    }
    let mut vks = Vec::with_capacity(keys.len());
    for k in keys {
        vks.push(parse_vk(k)?);
    }
    send_vk_inputs(&vks, false)?;
    let rev: Vec<u16> = vks.into_iter().rev().collect();
    send_vk_inputs(&rev, true)?;
    Ok(format!("Sent shortcut {}", keys.join("+")))
}

#[cfg(not(windows))]
fn run_l2_shortcut(_keys: &[String]) -> Result<String, ActionError> {
    Err(ActionError::ExecutionFailed("Windows-only".to_string()))
}

#[cfg(windows)]
fn run_l3_unicode_paste(text: &str) -> Result<String, ActionError> {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    const CF_UNICODETEXT_ID: u32 = 13;
    let utf16 = encode_utf16_null(text);
    let byte_len = utf16.len() * std::mem::size_of::<u16>();

    unsafe {
        OpenClipboard(None).map_err(|e| ActionError::ExecutionFailed(e.to_string()))?;
        let _ = EmptyClipboard();

        let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len)
            .map_err(|e| {
                let _ = CloseClipboard();
                ActionError::ExecutionFailed(e.to_string())
            })?;
        let ptr = GlobalLock(hmem) as *mut u16;
        if ptr.is_null() {
            let _ = CloseClipboard();
            return Err(ActionError::ExecutionFailed("GlobalLock failed".to_string()));
        }
        std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr, utf16.len());
        let _ = GlobalUnlock(hmem);

        if SetClipboardData(CF_UNICODETEXT_ID, Some(HANDLE(hmem.0))).is_err() {
            let _ = CloseClipboard();
            return Err(ActionError::ExecutionFailed(
                "SetClipboardData(CF_UNICODETEXT) failed".to_string(),
            ));
        }
        let _ = CloseClipboard();
    }

    run_l2_shortcut(&["Ctrl".to_string(), "V".to_string()])?;
    Ok(format!("Pasted {} Unicode chars", text.chars().count()))
}

#[cfg(not(windows))]
fn run_l3_unicode_paste(_text: &str) -> Result<String, ActionError> {
    Err(ActionError::ExecutionFailed("Windows-only".to_string()))
}

#[cfg(windows)]
fn run_l4_raw_click(
    x: i32,
    y: i32,
    right_button: bool,
    double_click: bool,
) -> Result<String, ActionError> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN,
        MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
        MOUSEINPUT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

    let (sw, sh) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
    if sw <= 1 || sh <= 1 {
        return Err(ActionError::ExecutionFailed("Invalid screen size".to_string()));
    }
    let abs_x = ((x as i64 * 65535) / (sw as i64 - 1)).clamp(0, 65535) as i32;
    let abs_y = ((y as i64 * 65535) / (sh as i64 - 1)).clamp(0, 65535) as i32;

    let (down_flag, up_flag) = if right_button {
        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
    } else {
        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
    };

    let mut inputs = vec![INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: abs_x,
                dy: abs_y,
                dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE,
                ..Default::default()
            },
        },
    }];

    let clicks = if double_click { 2 } else { 1 };
    for _ in 0..clicks {
        inputs.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: abs_x,
                    dy: abs_y,
                    dwFlags: down_flag,
                    ..Default::default()
                },
            },
        });
        inputs.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: abs_x,
                    dy: abs_y,
                    dwFlags: up_flag,
                    ..Default::default()
                },
            },
        });
    }

    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent != inputs.len() as u32 {
        return Err(ActionError::ExecutionFailed(
            "SendInput failed to inject mouse click".to_string(),
        ));
    }
    Ok(format!("Raw click at ({x},{y})"))
}

#[cfg(not(windows))]
fn run_l4_raw_click(
    _x: i32,
    _y: i32,
    _right_button: bool,
    _double_click: bool,
) -> Result<String, ActionError> {
    Err(ActionError::ExecutionFailed("Windows-only".to_string()))
}
