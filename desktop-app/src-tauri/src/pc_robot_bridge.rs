//! Localhost-only HTTP bridge (`127.0.0.1:9420`) connecting Python `ai-brain`
//! to the Rust `pc-robot` Windows automation engine.
//!
//! Endpoints:
//! - `GET  /health` -> service status, kill switch state, screen watching state
//! - `GET  /uia`    -> active window title, visible buttons, and input fields
//!                     (also supports `?max_elements=N` and `POST /uia` for compatibility)
//! - `POST /action` -> execute L0–L4 `ActionRequest` with kill switch, destructive
//!                     command blocklist, and `logs/actions.jsonl` audit logging.

use pc_robot::{
    capture_uia_snapshot, execute_action, global_kill_switch, ActionError, ActionRequest,
    AuditLogger,
};
use serde_json::json;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::pc_robot_commands;

pub const BRIDGE_BIND_ADDR: &str = "127.0.0.1:9420";
const MAX_REQUEST_BODY_BYTES: usize = 1024 * 1024; // 1 MiB
const DEFAULT_UIA_MAX_ELEMENTS: usize = 80;
const MAX_UIA_ELEMENTS: usize = 300;

static BRIDGE_STARTED: AtomicBool = AtomicBool::new(false);

/// Start the localhost-only HTTP bridge thread once per desktop app process.
pub fn start_http_bridge() {
    if BRIDGE_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }

    let _ = std::thread::Builder::new()
        .name("pc-robot-http-bridge".to_string())
        .spawn(|| {
            let listener = match TcpListener::bind(BRIDGE_BIND_ADDR) {
                Ok(l) => l,
                Err(err) => {
                    log::warn!("PC Robot HTTP bridge could not bind {BRIDGE_BIND_ADDR}: {err}");
                    return;
                }
            };
            log::info!("PC Robot HTTP bridge listening on http://{BRIDGE_BIND_ADDR}");

            for incoming in listener.incoming() {
                let Ok(stream) = incoming else {
                    continue;
                };
                let _ = std::thread::spawn(move || {
                    if let Err(err) = handle_connection(stream) {
                        log::debug!("PC Robot bridge connection error: {err}");
                    }
                });
            }
        });
}

fn handle_connection(mut stream: TcpStream) -> std::io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));

    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line)? == 0 {
        return Ok(());
    }

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");

    let mut content_length: usize = 0;
    let mut origin: Option<String> = None;

    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            let lower_name = name.trim().to_ascii_lowercase();
            let trimmed_val = value.trim();
            if lower_name == "content-length" {
                content_length = trimmed_val.parse::<usize>().unwrap_or(0);
            } else if lower_name == "origin" {
                origin = Some(trimmed_val.to_string());
            }
        }
    }

    if content_length > MAX_REQUEST_BODY_BYTES {
        return write_json_response(
            &mut stream,
            413,
            "Payload Too Large",
            &json!({ "status": "error", "error": "Request body exceeds 1 MiB limit" }),
            origin.as_deref(),
        );
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body)?;
    }

    let (path, query) = match raw_target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (raw_target, None),
    };

    if method == "OPTIONS" {
        return write_options_response(&mut stream, origin.as_deref());
    }

    match (method, path) {
        ("GET", "/health") => {
            let halted = global_kill_switch().is_halted();
            let watching = pc_robot_commands::pc_robot_get_screen_watching();
            write_json_response(
                &mut stream,
                200,
                "OK",
                &json!({
                    "status": "ok",
                    "service": "pc-robot-bridge",
                    "host": "127.0.0.1",
                    "port": 9420,
                    "kill_switch_halted": halted,
                    "kill_switch_hotkey": "Ctrl+Shift+X",
                    "screen_watching": watching,
                    "audit_log_path": "logs/actions.jsonl"
                }),
                origin.as_deref(),
            )
        }
        ("GET", "/uia") => {
            let max_elements = parse_max_elements_query(query)
                .unwrap_or(DEFAULT_UIA_MAX_ELEMENTS)
                .clamp(1, MAX_UIA_ELEMENTS);
            respond_uia(&mut stream, max_elements, origin.as_deref())
        }
        ("POST", "/uia") => {
            let max_elements = serde_json::from_slice::<serde_json::Value>(&body)
                .ok()
                .and_then(|v| v.get("max_elements").and_then(|n| n.as_u64()))
                .map(|n| n as usize)
                .unwrap_or(DEFAULT_UIA_MAX_ELEMENTS)
                .clamp(1, MAX_UIA_ELEMENTS);
            respond_uia(&mut stream, max_elements, origin.as_deref())
        }
        ("POST", "/action") => {
            let request: ActionRequest = match serde_json::from_slice(&body) {
                Ok(req) => req,
                Err(err) => {
                    return write_json_response(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({
                            "status": "error",
                            "error": format!("Invalid ActionRequest JSON: {err}")
                        }),
                        origin.as_deref(),
                    );
                }
            };

            let logger = AuditLogger::default_workspace_logger();
            match execute_action(&request, &logger, None) {
                Ok(result) => write_json_response(
                    &mut stream,
                    200,
                    "OK",
                    &serde_json::to_value(result).unwrap_or_else(|_| json!({ "success": true })),
                    origin.as_deref(),
                ),
                Err(ActionError::KilledByEmergencyStop) => write_json_response(
                    &mut stream,
                    409,
                    "Conflict",
                    &json!({
                        "status": "killed",
                        "success": false,
                        "error": ActionError::KilledByEmergencyStop.to_string()
                    }),
                    origin.as_deref(),
                ),
                Err(err @ ActionError::DestructiveCommandBlocked(_)) => write_json_response(
                    &mut stream,
                    403,
                    "Forbidden",
                    &json!({
                        "status": "blocked",
                        "success": false,
                        "error": err.to_string()
                    }),
                    origin.as_deref(),
                ),
                Err(err) => write_json_response(
                    &mut stream,
                    500,
                    "Internal Server Error",
                    &json!({
                        "status": "error",
                        "success": false,
                        "error": err.to_string()
                    }),
                    origin.as_deref(),
                ),
            }
        }
        _ => write_json_response(
            &mut stream,
            404,
            "Not Found",
            &json!({
                "status": "error",
                "error": format!("Route not found: {method} {path}")
            }),
            origin.as_deref(),
        ),
    }
}

fn respond_uia(
    stream: &mut TcpStream,
    max_elements: usize,
    origin: Option<&str>,
) -> std::io::Result<()> {
    match capture_uia_snapshot(max_elements) {
        Ok(snapshot) => write_json_response(
            stream,
            200,
            "OK",
            &serde_json::to_value(snapshot).unwrap_or_else(|_| json!({ "elements": [] })),
            origin,
        ),
        Err(err) => write_json_response(
            stream,
            500,
            "Internal Server Error",
            &json!({
                "status": "error",
                "error": err.to_string()
            }),
            origin,
        ),
    }
}

fn parse_max_elements_query(query: Option<&str>) -> Option<usize> {
    let q = query?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "max_elements" {
                return v.parse::<usize>().ok();
            }
        }
    }
    None
}

fn is_localhost_origin(origin: &str) -> bool {
    let lower = origin.trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    ) {
        return true;
    }
    let Some(rest) = lower.strip_prefix("http://") else {
        return false;
    };
    let host_port = rest.split('/').next().unwrap_or(rest);
    if host_port == "127.0.0.1" || host_port == "localhost" {
        return true;
    }
    if let Some(port) = host_port
        .strip_prefix("127.0.0.1:")
        .or_else(|| host_port.strip_prefix("localhost:"))
    {
        return !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

fn write_options_response(stream: &mut TcpStream, origin: Option<&str>) -> std::io::Result<()> {
    let mut headers = String::from(
        "HTTP/1.1 204 No Content\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type\r\n\
         Connection: close\r\n",
    );
    if let Some(o) = origin.filter(|v| is_localhost_origin(v)) {
        headers.push_str(&format!("Access-Control-Allow-Origin: {o}\r\n"));
        headers.push_str("Vary: Origin\r\n");
    }
    headers.push_str("\r\n");
    stream.write_all(headers.as_bytes())?;
    stream.flush()
}

fn write_json_response(
    stream: &mut TcpStream,
    status_code: u16,
    reason: &str,
    payload: &serde_json::Value,
    origin: Option<&str>,
) -> std::io::Result<()> {
    let body = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let mut headers = format!(
        "HTTP/1.1 {status_code} {reason}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Connection: close\r\n",
        body.len()
    );
    if let Some(o) = origin.filter(|v| is_localhost_origin(v)) {
        headers.push_str(&format!("Access-Control-Allow-Origin: {o}\r\n"));
        headers.push_str("Vary: Origin\r\n");
    }
    headers.push_str("\r\n");
    stream.write_all(headers.as_bytes())?;
    stream.write_all(&body)?;
    stream.flush()
}
