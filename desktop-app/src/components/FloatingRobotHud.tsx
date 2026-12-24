import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isRealTauri } from "@/lib/runtime";
import "./FloatingRobotHud.css";

export interface AuditEntry {
  timestamp_utc: string;
  level: "L0" | "L1" | "L2" | "L3" | "L4" | string;
  target: string;
  success: boolean;
  detail: string;
  duration_ms: number;
}

interface ByoSettings {
  has_gemini_key: boolean;
  has_groq_key: boolean;
  ollama_url: string;
  kokoro_url: string;
}

type HudTab = "live" | "audit" | "settings";
type VoiceState = "idle" | "listening" | "speaking";

export const FloatingRobotHud: React.FC = () => {
  const [expanded, setExpanded] = useState(true);
  const [activeTab, setActiveTab] = useState<HudTab>("live");
  const [voiceState, setVoiceState] = useState<VoiceState>("listening");
  const [watchingScreen, setWatchingScreen] = useState(true);
  const [networkMode, setNetworkMode] = useState<"ONLINE" | "OFFLINE">("ONLINE");
  const [halted, setHalted] = useState(false);
  const [androidConnected, setAndroidConnected] = useState(false);
  const [aiCallAutoAnswer, setAiCallAutoAnswer] = useState(false);
  const [bridgeWs, setBridgeWs] = useState<WebSocket | null>(null);

  // BYO-Key Settings (stored in OS keychain, never hardcoded)
  const [geminiKey, setGeminiKey] = useState("");
  const [groqKey, setGroqKey] = useState("");
  const [ollamaUrl, setOllamaUrl] = useState("http://localhost:11434/v1");
  const [kokoroUrl, setKokoroUrl] = useState("http://localhost:8880/v1");
  const [settingsMsg, setSettingsMsg] = useState("");

  // Replay & Audit
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedIndices, setSelectedIndices] = useState<number[]>([]);
  const [replayMsg, setReplayMsg] = useState("");

  useEffect(() => {
    invoke<boolean>("pc_robot_get_screen_watching")
      .then(setWatchingScreen)
      .catch(() => {});
    invoke<boolean>("pc_robot_kill_switch_status")
      .then(setHalted)
      .catch(() => {});
    invoke<ByoSettings>("pc_robot_load_byo_settings")
      .then((cfg) => {
        setOllamaUrl(cfg.ollama_url);
        setKokoroUrl(cfg.kokoro_url);
        if (cfg.has_gemini_key || cfg.has_groq_key) {
          setSettingsMsg("Keys loaded from OS Keychain");
        }
      })
      .catch(() => {});

    // Connect to local Python AI-Brain & Android Bridge only inside real Tauri desktop
    if (!isRealTauri()) {
      setNetworkMode("OFFLINE");
      setAndroidConnected(false);
      return;
    }

    // Connect to Python AI-Brain status badge WebSocket
    let ws: WebSocket | null = null;
    try {
      ws = new WebSocket("ws://127.0.0.1:8765");
      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data.type === "status_badge" && (data.badge === "ONLINE" || data.badge === "OFFLINE")) {
            setNetworkMode(data.badge);
          }
        } catch {
          // ignore malformed event
        }
      };
      ws.onerror = () => setNetworkMode("OFFLINE");
    } catch {
      setNetworkMode("OFFLINE");
    }
    // Connect to Android LAN/USB WebSocket Bridge
    let androidWs: WebSocket | null = null;
    try {
      androidWs = new WebSocket("ws://127.0.0.1:9455");
      androidWs.onopen = () => {
        androidWs?.send(JSON.stringify({ type: "register_hud" }));
      };
      androidWs.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data.type === "android_bridge_status") {
            setAndroidConnected(Boolean(data.android_connected));
            setAiCallAutoAnswer(Boolean(data.ai_call_auto_answer));
          }
        } catch {
          // ignore
        }
      };
      setBridgeWs(androidWs);
    } catch {
      setAndroidConnected(false);
    }

    return () => {
      ws?.close();
      androidWs?.close();
    };
  }, []);

  const toggleAiCallAutoAnswer = () => {
    const next = !aiCallAutoAnswer;
    setAiCallAutoAnswer(next);
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) {
      bridgeWs.send(JSON.stringify({ type: "set_ai_call_auto_answer", enabled: next }));
    }
  };

  const loadAudit = async () => {
    try {
      const entries = await invoke<AuditEntry[]>("pc_robot_read_audit_log", { limit: 100 });
      setAuditEntries(entries);
    } catch (err) {
      setReplayMsg(String(err));
    }
  };

  useEffect(() => {
    if (activeTab === "audit") {
      loadAudit();
    }
  }, [activeTab]);

  const toggleScreenWatch = async () => {
    const next = !watchingScreen;
    setWatchingScreen(next);
    try {
      await invoke("pc_robot_set_screen_watching", { enabled: next });
    } catch {
      // ignore outside Tauri
    }
  };

  const toggleKillSwitch = async () => {
    if (halted) {
      await invoke("pc_robot_reset_kill_switch").catch(() => {});
      setHalted(false);
    } else {
      await invoke("pc_robot_trigger_kill_switch").catch(() => {});
      setHalted(true);
    }
  };

  const minimizeToTray = async () => {
    await invoke("pc_robot_minimize_to_tray").catch(() => {});
  };

  const saveByoSettings = async () => {
    try {
      await invoke("pc_robot_save_byo_settings", {
        input: {
          gemini_api_key: geminiKey,
          groq_api_key: groqKey,
          ollama_url: ollamaUrl,
          kokoro_url: kokoroUrl,
        },
      });
      setGeminiKey("");
      setGroqKey("");
      setSettingsMsg("Saved securely to Windows Credential Manager.");
    } catch (err) {
      setSettingsMsg(`Error: ${String(err)}`);
    }
  };

  const filteredAudit = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return auditEntries;
    return auditEntries.filter(
      (e) =>
        e.level.toLowerCase().includes(q) ||
        e.target.toLowerCase().includes(q) ||
        e.detail.toLowerCase().includes(q)
    );
  }, [auditEntries, searchQuery]);

  const toggleSelectAudit = (idx: number) => {
    setSelectedIndices((prev) =>
      prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx]
    );
  };

  const replaySelected = async () => {
    const chosen = selectedIndices
      .map((i) => filteredAudit[i])
      .filter((e) => e && ["L0", "L1", "L2", "L3"].includes(e.level));
    if (chosen.length === 0) {
      setReplayMsg("Select one or more L0-L3 actions to replay.");
      return;
    }
    const actions = chosen.map((e) => {
      if (e.level === "L0") {
        return { kind: "cli_command", command: e.target, explicit_approval: false };
      }
      if (e.level === "L1") {
        const [win, elem] = e.target.split("::");
        return { kind: "uia_click", element_name: elem || e.target, window_title: win === "*" ? null : win };
      }
      if (e.level === "L2") {
        return { kind: "shortcut", keys: e.target.split("+") };
      }
      return { kind: "unicode_paste", text: e.target.replace(/^paste\(/, "").replace(/\)$/, "") };
    });
    try {
      const res = await invoke<unknown[]>("pc_robot_replay_workflow", { actions });
      setReplayMsg(`Replayed ${res.length} step(s) successfully.`);
      loadAudit();
    } catch (err) {
      setReplayMsg(`Replay halted: ${String(err)}`);
    }
  };

  return (
    <div className="robot-hud-shell">
      {/* Compact Draggable Pill Dock */}
      <div className="robot-hud-pill" data-tauri-drag-region>
        <div
          className="robot-waveform"
          title={`Voice: ${voiceState}`}
          onClick={() =>
            setVoiceState((s) =>
              s === "listening" ? "speaking" : s === "speaking" ? "idle" : "listening"
            )
          }
        >
          {[10, 18, 13, 20, 12].map((h, idx) => (
            <span
              key={idx}
              className={`robot-wave-bar ${voiceState}`}
              style={{ height: `${h}px`, animationDelay: `${idx * 0.12}s` }}
            />
          ))}
        </div>

        <button
          className="privacy-dot-btn"
          onClick={toggleScreenWatch}
          title="Click to pause/resume screen share"
        >
          <span className={`privacy-dot ${watchingScreen ? "" : "paused"}`} />
          <span>{watchingScreen ? "Watching Screen" : "Screen Paused"}</span>
        </button>

        <span className={`hud-badge ${networkMode === "ONLINE" ? "online" : "offline"}`}>
          {networkMode}
        </span>

        <button
          className={`kill-switch-btn ${halted ? "halted" : ""}`}
          onClick={toggleKillSwitch}
          title="Global Hardware Kill Switch (Ctrl+Shift+X)"
        >
          {halted ? "RESUME AI" : "STOP · Ctrl+Shift+X"}
        </button>

        <button
          className="hud-icon-btn"
          onClick={() => setExpanded((e) => !e)}
          title={expanded ? "Collapse to Pill" : "Expand Control Panel"}
        >
          {expanded ? "▾" : "▴"}
        </button>
        <button className="hud-icon-btn" onClick={minimizeToTray} title="Minimize to System Tray">
          —
        </button>
      </div>

      {expanded && (
        <div className="hud-body">
          <div className="hud-tabs">
            <button
              className={`hud-tab-btn ${activeTab === "live" ? "active" : ""}`}
              onClick={() => setActiveTab("live")}
            >
              Live HUD
            </button>
            <button
              className={`hud-tab-btn ${activeTab === "audit" ? "active" : ""}`}
              onClick={() => setActiveTab("audit")}
            >
              Replay &amp; Audit
            </button>
            <button
              className={`hud-tab-btn ${activeTab === "settings" ? "active" : ""}`}
              onClick={() => setActiveTab("settings")}
            >
              BYO-Key Settings
            </button>
          </div>

          {activeTab === "live" && (
            <div style={{ fontSize: "12px", color: "#cbd5e1", lineHeight: 1.5 }}>
              <div>
                <strong>Mode:</strong> {networkMode} ·{" "}
                <strong>Screen:</strong> {watchingScreen ? "960x540 Dirty-Diff Active" : "Paused"}
              </div>
              <div>
                <strong>Emergency Stop:</strong> Press <code>Ctrl+Shift+X</code> anytime to halt L0–L4 actions.
              </div>
              <div style={{ display: "flex", gap: "8px", marginTop: "10px", flexWrap: "wrap" }}>
                <span className={`hud-badge ${androidConnected ? "online" : "offline"}`}>
                  Android Bridge: {androidConnected ? "Connected" : "Disconnected"}
                </span>
                <button
                  className="privacy-dot-btn"
                  onClick={toggleAiCallAutoAnswer}
                  title="Toggle Termux + Root AI Call Auto-Answer"
                >
                  <span className={`privacy-dot ${aiCallAutoAnswer ? "" : "paused"}`} />
                  <span>AI Call Auto-Answer: {aiCallAutoAnswer ? "On" : "Off"}</span>
                </button>
              </div>
            </div>
          )}

          {activeTab === "audit" && (
            <div>
              <input
                className="hud-input"
                placeholder="Search logs/actions.jsonl (L0-L4, target)..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              <div className="audit-list">
                {filteredAudit.length === 0 && (
                  <div style={{ color: "#94a3b8", fontSize: "11px" }}>No recorded actions yet.</div>
                )}
                {filteredAudit.map((entry, idx) => (
                  <label key={`${entry.timestamp_utc}-${idx}`} className="audit-row">
                    <input
                      type="checkbox"
                      disabled={!["L0", "L1", "L2", "L3"].includes(entry.level)}
                      checked={selectedIndices.includes(idx)}
                      onChange={() => toggleSelectAudit(idx)}
                    />
                    <span style={{ color: "#38bdf8", fontWeight: 800 }}>{entry.level}</span>
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>
                      {entry.target}
                    </span>
                    <span style={{ color: entry.success ? "#34d399" : "#f87171" }}>
                      {entry.success ? "OK" : "BLOCKED"}
                    </span>
                  </label>
                ))}
              </div>
              <button className="hud-primary-btn" onClick={replaySelected}>
                Replay Workflow (Selected L0–L3)
              </button>
              {replayMsg && (
                <div style={{ marginTop: "6px", fontSize: "11px", color: "#94a3b8" }}>
                  {replayMsg}
                </div>
              )}
            </div>
          )}

          {activeTab === "settings" && (
            <div>
              <label style={{ fontSize: "11px", color: "#94a3b8" }}>Gemini API Key (OS Keychain)</label>
              <input
                type="password"
                className="hud-input"
                placeholder="AIza... (stored in Windows Credential Manager)"
                value={geminiKey}
                onChange={(e) => setGeminiKey(e.target.value)}
              />
              <label style={{ fontSize: "11px", color: "#94a3b8" }}>Groq API Key (OS Keychain)</label>
              <input
                type="password"
                className="hud-input"
                placeholder="gsk_... (stored in Windows Credential Manager)"
                value={groqKey}
                onChange={(e) => setGroqKey(e.target.value)}
              />
              <label style={{ fontSize: "11px", color: "#94a3b8" }}>Offline Ollama URL</label>
              <input
                className="hud-input"
                value={ollamaUrl}
                onChange={(e) => setOllamaUrl(e.target.value)}
              />
              <label style={{ fontSize: "11px", color: "#94a3b8" }}>Offline Kokoro TTS URL</label>
              <input
                className="hud-input"
                value={kokoroUrl}
                onChange={(e) => setKokoroUrl(e.target.value)}
              />
              <button className="hud-primary-btn" onClick={saveByoSettings}>
                Save Keys &amp; Offline URLs
              </button>
              {settingsMsg && (
                <div style={{ marginTop: "6px", fontSize: "11px", color: "#34d399" }}>
                  {settingsMsg}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
