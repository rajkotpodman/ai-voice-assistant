//! Windows 10/11 x64 PC Robot Engine v0.2.0:
//! - Live Screen Perception (960x540 JPEG + dirty-region diffing + UIA snapshot)
//! - Browser DOM Mode (Chrome/Edge/Firefox clean elements + CAPTCHA/login handoff)
//! - Amber Takeover Halo & Instant User Override (`USER_CONTROL`)
//! - Self-Writing Voice Skills (`logs/skills.json`) & Routine Compiler
//! - 5-Level Action Ladder (L0 CLI -> L1 UIA -> L2 Shortcut -> L3 Unicode Paste -> L4 Raw Click)
//! - Hardware Kill Switch (Ctrl+Shift+X) & JSONL Audit Logger

pub mod action_ladder;
pub mod browser_dom;
pub mod screen_perception;
pub mod security;
pub mod skills;
pub mod takeover;

pub use action_ladder::{
    encode_utf16_null, execute_action, is_destructive_command, ActionError, ActionLevel,
    ActionRequest, ActionResult,
};
pub use browser_dom::{
    capture_browser_dom, detect_browser_name, detect_handoff, BrowserDomSnapshot, DomElement,
    HandoffSignal,
};
pub use screen_perception::{
    capture_screen_frame, capture_uia_snapshot, CapturedFrame, DirtyRect, ScreenPerceptionConfig,
    ScreenPerceptionEngine, UiaElement, UiaSnapshot,
};
pub use security::{global_kill_switch, AuditEntry, AuditLogger, KillSwitch};
pub use skills::{SkillCandidate, SkillsStore, VoiceSkill};
pub use takeover::{global_takeover, AmberTakeoverController, TakeoverState, TakeoverStatus};
