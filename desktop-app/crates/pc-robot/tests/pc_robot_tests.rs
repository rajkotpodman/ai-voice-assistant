use image::{Rgba, RgbaImage};
use pc_robot::{
    encode_utf16_null, execute_action, is_destructive_command, ActionError, ActionRequest,
    AuditLogger, KillSwitch, ScreenPerceptionConfig, ScreenPerceptionEngine,
};
use std::sync::Arc;

#[test]
fn test_dirty_region_diffing_and_960x540_jpeg() {
    let mut engine = ScreenPerceptionEngine::new(ScreenPerceptionConfig::default());
    let img1 = RgbaImage::from_pixel(1920, 1080, Rgba([20, 30, 40, 255]));

    let frame1 = engine.process_rgba_frame(&img1).unwrap().expect("first frame emits");
    assert_eq!(frame1.width, 960);
    assert_eq!(frame1.height, 540);
    assert!(!frame1.jpeg_bytes.is_empty());

    // Identical frame -> None (0 token cost)
    assert!(engine.process_rgba_frame(&img1).unwrap().is_none());

    // Modify a 200x200 region -> emits dirty frame
    let mut img2 = img1.clone();
    for y in 100..300 {
        for x in 100..300 {
            img2.put_pixel(x, y, Rgba([240, 200, 40, 255]));
        }
    }
    let frame2 = engine.process_rgba_frame(&img2).unwrap().expect("changed frame emits");
    assert!(!frame2.changed_regions.is_empty());
    assert!(frame2.changed_ratio > 0.005);
}

#[test]
fn test_destructive_command_guard_and_audit_log() {
    for bad in [
        "format C:",
        "rmdir /s /q C:\\temp",
        "del /s /q *.log",
        "shutdown /s /t 0",
    ] {
        assert!(is_destructive_command(bad), "expected destructive: {bad}");
    }
    assert!(!is_destructive_command("echo hello"));

    let tmp_log = std::env::temp_dir().join("pc_robot_audit_test.jsonl");
    let _ = std::fs::remove_file(&tmp_log);
    let logger = AuditLogger::new(&tmp_log);
    let ks = Arc::new(KillSwitch::new());

    let blocked = execute_action(
        &ActionRequest::CliCommand {
            command: "rmdir /s /q C:\\important".to_string(),
            explicit_approval: false,
        },
        &logger,
        Some(&ks),
    );
    assert!(matches!(blocked, Err(ActionError::DestructiveCommandBlocked(_))));

    let ok = execute_action(
        &ActionRequest::CliCommand {
            command: "echo safe_ok".to_string(),
            explicit_approval: false,
        },
        &logger,
        Some(&ks),
    );
    assert!(ok.is_ok());

    let logged = std::fs::read_to_string(&tmp_log).unwrap();
    assert_eq!(logged.lines().count(), 2);
    assert!(logged.contains("\"level\":\"L0\""));
    let parsed = logger.read_entries(10).unwrap();
    assert_eq!(parsed.len(), 2);
    assert!(parsed[0].success);
    assert!(!parsed[1].success);
    let _ = std::fs::remove_file(&tmp_log);
}

#[test]
fn test_kill_switch_halts_all_actions() {
    let tmp_log = std::env::temp_dir().join("pc_robot_ks_test.jsonl");
    let _ = std::fs::remove_file(&tmp_log);
    let logger = AuditLogger::new(&tmp_log);
    let ks = Arc::new(KillSwitch::new());
    ks.trigger();

    let res = execute_action(
        &ActionRequest::CliCommand {
            command: "echo should_not_run".to_string(),
            explicit_approval: true,
        },
        &logger,
        Some(&ks),
    );
    assert!(matches!(res, Err(ActionError::KilledByEmergencyStop)));

    ks.reset();
    let res2 = execute_action(
        &ActionRequest::CliCommand {
            command: "echo resumed".to_string(),
            explicit_approval: false,
        },
        &logger,
        Some(&ks),
    );
    assert!(res2.is_ok());
    let _ = std::fs::remove_file(&tmp_log);
}

#[test]
fn test_unicode_utf16_encoding_english_hindi_gujarati() {
    let samples = [
        "Hello Windows 11",
        "नमस्ते भारत, एआई असिस्टेंट तैयार है",
        "નમસ્તે ગુજરાત, AI રોબોટ તૈયાર છે",
    ];
    for s in samples {
        let u16_buf = encode_utf16_null(s);
        assert_eq!(*u16_buf.last().unwrap(), 0);
        let decoded = String::from_utf16(&u16_buf[..u16_buf.len() - 1]).unwrap();
        assert_eq!(decoded, s);
    }
}
