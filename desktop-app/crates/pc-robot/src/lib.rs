//! Windows 10/11 x64 PC Robot Engine:
//! - Live Screen Perception (960x540 JPEG + dirty-region diffing + UIA snapshot)
//! - 5-Level Action Ladder (L0 CLI -> L1 UIA -> L2 Shortcut -> L3 Unicode Paste -> L4 Raw Click)
//! - Hardware Kill Switch (Ctrl+Shift+X) & JSONL Audit Logger

pub mod action_ladder;
pub mod screen_perception;
pub mod security;

pub use action_ladder::{
    encode_utf16_null, execute_action, is_destructive_command, ActionError, ActionLevel,
    ActionRequest, ActionResult,
};
pub use screen_perception::{
    CapturedFrame, DirtyRect, ScreenPerceptionConfig, ScreenPerceptionEngine, UiaElement,
    UiaSnapshot, capture_uia_snapshot,
};
pub use security::{AuditEntry, AuditLogger, KillSwitch, global_kill_switch};
