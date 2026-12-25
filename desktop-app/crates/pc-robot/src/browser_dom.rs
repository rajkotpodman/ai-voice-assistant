//! Browser DOM Mode (inspired by CursorTouch/Windows-MCP `use_dom=True`)
//! plus Human-in-the-Loop CAPTCHA / Login / OTP handoff detection.

use anyhow::Result;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DomElement {
    pub index: usize,
    pub role: String, // "link" | "button" | "input" | "combobox" | "checkbox" | "tab" | "heading"
    pub text: String,
    pub bounding_rect: [i32; 4],
    pub is_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandoffSignal {
    pub needed: bool,
    pub reason: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserDomSnapshot {
    pub is_browser: bool,
    pub browser_name: String,
    pub window_title: String,
    pub page_url: Option<String>,
    pub elements: Vec<DomElement>,
    pub handoff: HandoffSignal,
}

/// Detect whether the active window title belongs to Chrome, Edge, Firefox, or Brave.
pub fn detect_browser_name(window_title: &str) -> Option<&'static str> {
    let lower = window_title.to_ascii_lowercase();
    if lower.contains("google chrome") || lower.ends_with(" - chrome") {
        Some("Chrome")
    } else if lower.contains("microsoft edge") || lower.contains("microsoft\u{200b} edge") || lower.ends_with(" - edge") {
        Some("Edge")
    } else if lower.contains("mozilla firefox") || lower.ends_with(" - firefox") {
        Some("Firefox")
    } else if lower.ends_with(" - brave") {
        Some("Brave")
    } else {
        None
    }
}

/// Inspect extracted page text/title/URL for login, OTP, 2FA, or CAPTCHA human handoff triggers.
pub fn detect_handoff(window_title: &str, page_url: Option<&str>, elements: &[DomElement]) -> HandoffSignal {
    let mut hay = String::new();
    hay.push_str(&window_title.to_ascii_lowercase());
    hay.push(' ');
    if let Some(u) = page_url {
        hay.push_str(&u.to_ascii_lowercase());
        hay.push(' ');
    }
    for el in elements.iter().take(60) {
        hay.push_str(&el.text.to_ascii_lowercase());
        hay.push(' ');
    }

    let captcha_terms = [
        "captcha",
        "recaptcha",
        "hcaptcha",
        "turnstile",
        "verify you are human",
        "i'm not a robot",
        "security check",
    ];
    if captcha_terms.iter().any(|t| hay.contains(t)) {
        return HandoffSignal {
            needed: true,
            reason: "captcha".to_string(),
            message: "Hey, I hit a CAPTCHA verification. Please solve it and I will resume automatically.".to_string(),
        };
    }

    let otp_terms = [
        "one-time password",
        "verification code",
        "enter otp",
        "two-factor",
        "2-step verification",
        "authenticator code",
    ];
    if otp_terms.iter().any(|t| hay.contains(t)) {
        return HandoffSignal {
            needed: true,
            reason: "otp".to_string(),
            message: "Please enter your OTP or 2FA code — I'm paused and will resume once you're signed in.".to_string(),
        };
    }

    let login_terms = [
        "/login",
        "/signin",
        "sign in to",
        "enter your password",
        "forgot password",
    ];
    if login_terms.iter().any(|t| hay.contains(t)) {
        return HandoffSignal {
            needed: true,
            reason: "login".to_string(),
            message: "This page needs your login credentials. Please sign in and I'll take over again.".to_string(),
        };
    }

    HandoffSignal {
        needed: false,
        reason: "none".to_string(),
        message: String::new(),
    }
}

/// Extract clean web page links, buttons, and inputs directly from Chrome/Edge/Firefox via UIA DOM mode.
#[cfg(windows)]
pub fn capture_browser_dom(max_elements: usize) -> Result<BrowserDomSnapshot> {
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, UIA_ButtonControlTypeId,
        UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_DocumentControlTypeId,
        UIA_EditControlTypeId, UIA_HyperlinkControlTypeId, UIA_TabItemControlTypeId,
        UIA_TextControlTypeId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW};

    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            anyhow::bail!("No active foreground window");
        }

        let mut title_buf = [0u16; 512];
        let len = GetWindowTextW(hwnd, &mut title_buf);
        let window_title = String::from_utf16_lossy(&title_buf[..len as usize]);
        let browser_name = detect_browser_name(&window_title).unwrap_or("Unknown").to_string();
        let is_browser = browser_name != "Unknown";

        let automation: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
        let root = automation.ElementFromHandle(hwnd)?;
        let walker = automation.ControlViewWalker()?;

        let mut page_url: Option<String> = None;
        let mut doc_root: Option<IUIAutomationElement> = None;

        // First shallow pass: locate address bar URL and web Document root.
        let mut shallow: Vec<(IUIAutomationElement, usize)> = vec![(root.clone(), 0)];
        while let Some((el, depth)) = shallow.pop() {
            let ctype = el.CurrentControlType().map(|c| c.0).unwrap_or(0);
            let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
            if ctype == UIA_DocumentControlTypeId.0 && doc_root.is_none() {
                doc_root = Some(el.clone());
            }
            if ctype == UIA_EditControlTypeId.0 && page_url.is_none() {
                let ln = name.to_ascii_lowercase();
                if ln.contains("address") || ln.contains("search bar") || ln.contains("url") {
                    page_url = el.CurrentHelpText().ok().map(|s| s.to_string()).filter(|s| !s.is_empty());
                }
            }
            if depth < 4 && (doc_root.is_none() || page_url.is_none()) {
                push_children_bounded(&walker, &el, depth + 1, 32, &mut shallow);
            }
        }

        // Second pass: walk the Document subtree (or active window if non-browser) for clean DOM controls.
        let start_node = doc_root.unwrap_or(root);
        let mut elements = Vec::new();
        let mut stack: Vec<(IUIAutomationElement, usize)> = vec![(start_node, 0)];
        let limit = max_elements.clamp(1, 250);

        while let Some((el, depth)) = stack.pop() {
            if elements.len() >= limit {
                break;
            }
            let ctype = el.CurrentControlType().map(|c| c.0).unwrap_or(0);
            let role = match ctype {
                x if x == UIA_HyperlinkControlTypeId.0 => Some("link"),
                x if x == UIA_ButtonControlTypeId.0 => Some("button"),
                x if x == UIA_EditControlTypeId.0 => Some("input"),
                x if x == UIA_ComboBoxControlTypeId.0 => Some("combobox"),
                x if x == UIA_CheckBoxControlTypeId.0 => Some("checkbox"),
                x if x == UIA_TabItemControlTypeId.0 => Some("tab"),
                x if x == UIA_TextControlTypeId.0 && depth <= 3 => Some("heading"),
                _ => None,
            };

            if let Some(r) = role {
                let text = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                let trimmed = text.trim();
                let rect = el.CurrentBoundingRectangle().unwrap_or_default();
                let enabled = el.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(false);
                if !trimmed.is_empty() && rect.right > rect.left && rect.bottom > rect.top {
                    elements.push(DomElement {
                        index: elements.len() + 1,
                        role: r.to_string(),
                        text: trimmed.chars().take(120).collect(),
                        bounding_rect: [rect.left, rect.top, rect.right, rect.bottom],
                        is_enabled: enabled,
                    });
                }
            }

            if depth < 7 {
                push_children_bounded(&walker, &el, depth + 1, 64, &mut stack);
            }
        }

        let handoff = detect_handoff(&window_title, page_url.as_deref(), &elements);
        Ok(BrowserDomSnapshot {
            is_browser,
            browser_name,
            window_title,
            page_url,
            elements,
            handoff,
        })
    }
}

#[cfg(windows)]
unsafe fn push_children_bounded(
    walker: &windows::Win32::UI::Accessibility::IUIAutomationTreeWalker,
    parent: &windows::Win32::UI::Accessibility::IUIAutomationElement,
    next_depth: usize,
    max_siblings: usize,
    stack: &mut Vec<(windows::Win32::UI::Accessibility::IUIAutomationElement, usize)>,
) {
    let mut children = Vec::new();
    if let Ok(mut curr) = walker.GetFirstChildElement(parent) {
        children.push(curr.clone());
        while let Ok(next) = walker.GetNextSiblingElement(&curr) {
            children.push(next.clone());
            curr = next;
            if children.len() >= max_siblings {
                break;
            }
        }
    }
    for child in children.into_iter().rev() {
        stack.push((child, next_depth));
    }
}

#[cfg(not(windows))]
pub fn capture_browser_dom(_max_elements: usize) -> Result<BrowserDomSnapshot> {
    anyhow::bail!("Browser DOM UIA capture is only supported on Windows 10/11")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_browsers_and_captcha_handoff() {
        assert_eq!(detect_browser_name("GitHub - Google Chrome"), Some("Chrome"));
        assert_eq!(detect_browser_name("Docs - Microsoft Edge"), Some("Edge"));
        assert_eq!(detect_browser_name("Notepad"), None);

        let elements = vec![DomElement {
            index: 1,
            role: "button".into(),
            text: "Verify you are human".into(),
            bounding_rect: [0, 0, 100, 30],
            is_enabled: true,
        }];
        let signal = detect_handoff("Security Check - Chrome", Some("https://example.com"), &elements);
        assert!(signal.needed);
        assert_eq!(signal.reason, "captcha");
    }
}
