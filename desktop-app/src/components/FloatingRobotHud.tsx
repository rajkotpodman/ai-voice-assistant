import React, { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isRealTauri } from "@/lib/runtime";
import { publishAvatarState } from "@/lib/avatarState";
import { AmberTakeoverHalo, type TakeoverSnapshot } from "./AmberTakeoverHalo";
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

interface VoiceSkill {
  slug: string;
  name: string;
  description: string;
  trigger_phrases: string[];
  actions: Array<Record<string, unknown>>;
  run_count: number;
}

interface SkillCandidate {
  suggested_name: string;
  signature: string;
  occurrences: number;
  actions: Array<Record<string, unknown>>;
}

interface DomElementItem {
  index: number;
  role: string;
  text: string;
}

interface DomSnapshotView {
  browser_name: string;
  window_title: string;
  page_url: string | null;
  elements: DomElementItem[];
  handoff: { needed: boolean; reason: string; message: string };
}

interface LocalMemoryItem {
  id: string;
  kind: string;
  content: string;
  tags: string;
}

interface WatcherItem {
  id: string;
  kind: string;
  target: string;
  message: string;
  triggered_count: number;
}

interface RouterResult {
  matched: boolean;
  route: string;
  latencyMs: number;
  reply: string;
}

type HudTab = "live" | "audit" | "skills" | "settings";
type VoiceState = "idle" | "listening" | "speaking";

const IDLE_TAKEOVER: TakeoverSnapshot = {
  state: "IDLE",
  halo_visible: false,
  countdown_remaining_ms: 0,
  current_action: null,
  last_reason: "Ready",
  override_count: 0,
};

function robotUrl(route: string): string {
  return isRealTauri()
    ? `http://127.0.0.1:9420${route}`
    : `/api/robot${route}`;
}

export const FloatingRobotHud: React.FC = () => {
  const [expanded, setExpanded] = useState(true);
  const [activeTab, setActiveTab] = useState<HudTab>("live");
  const [voiceState, setVoiceState] = useState<VoiceState>("listening");
  const [watchingScreen, setWatchingScreen] = useState(true);
  const [networkMode, setNetworkMode] = useState<"ONLINE" | "OFFLINE">("ONLINE");
  const [halted, setHalted] = useState(false);
  const [androidConnected, setAndroidConnected] = useState(false);
  const [aiCallAutoAnswer, setAiCallAutoAnswer] = useState(false);
  const [phoneStatus, setPhoneStatus] = useState<string>("Disconnected");
  const [phoneMode, setPhoneMode] = useState<"bluetooth" | "cable" | "ask">("bluetooth");
  const [useScrcpy, setUseScrcpy] = useState(false);
  const [phonePrompt, setPhonePrompt] = useState("");
  const [phoneToast, setPhoneToast] = useState("");
  const [bridgeWs, setBridgeWs] = useState<WebSocket | null>(null);
  const [brainWs, setBrainWs] = useState<WebSocket | null>(null);
  const [takeover, setTakeover] = useState<TakeoverSnapshot>(IDLE_TAKEOVER);
  const [wakeWordEnabled, setWakeWordEnabled] = useState(true);
  const [wakeWordModel, setWakeWordModel] = useState("hey_jarvis");
  const [whisperMode, setWhisperMode] = useState<"auto" | "on" | "off">("auto");
  const [whisperActive, setWhisperActive] = useState(false);
  const [enableFsTool, setEnableFsTool] = useState(true);
  const [enableWebTool, setEnableWebTool] = useState(true);
  const [firecrawlConfigured, setFirecrawlConfigured] = useState(false);

  // BYO-Key Settings (stored in OS keychain, never hardcoded)
  const [geminiKey, setGeminiKey] = useState("");
  const [groqKey, setGroqKey] = useState("");
  const [ollamaUrl, setOllamaUrl] = useState("http://localhost:11434/v1");
  const [kokoroUrl, setKokoroUrl] = useState("http://localhost:8880/v1");
  const [settingsMsg, setSettingsMsg] = useState("");

  // Replay, Audit & Save as Skill
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedIndices, setSelectedIndices] = useState<number[]>([]);
  const [replayMsg, setReplayMsg] = useState("");
  const [skillNameInput, setSkillNameInput] = useState("");
  const [skills, setSkills] = useState<VoiceSkill[]>([]);
  const [candidates, setCandidates] = useState<SkillCandidate[]>([]);
  const [skillMsg, setSkillMsg] = useState("");

  // Browser DOM, Instant Router, Memory & Watchers
  const [domView, setDomView] = useState<DomSnapshotView | null>(null);
  const [routerInput, setRouterInput] = useState("");
  const [routerResult, setRouterResult] = useState<RouterResult | null>(null);
  const [memories, setMemories] = useState<LocalMemoryItem[]>([]);
  const [memoryInput, setMemoryInput] = useState("");
  const [watchers, setWatchers] = useState<WatcherItem[]>([]);
  const [watcherTarget, setWatcherTarget] = useState("");
  const [watcherAlert, setWatcherAlert] = useState("");

  const loadSkillsAndMeta = useCallback(async () => {
    try {
      const [skRes, candRes, memRes, wRes, tRes, vpRes] = await Promise.all([
        fetch(robotUrl("/skills")).then((r) => r.json()).catch(() => ({ skills: [] })),
        fetch(robotUrl("/skills/candidates")).then((r) => r.json()).catch(() => ({ candidates: [] })),
        isRealTauri() ? Promise.resolve({ memories: [] }) : fetch("/api/robot/memory").then((r) => r.json()).catch(() => ({ memories: [] })),
        isRealTauri() ? Promise.resolve({ watchers: [] }) : fetch("/api/robot/watchers").then((r) => r.json()).catch(() => ({ watchers: [] })),
        fetch(robotUrl("/takeover")).then((r) => r.json()).catch(() => IDLE_TAKEOVER),
        isRealTauri() ? Promise.resolve(null) : fetch("/api/voice/prefs").then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (Array.isArray(skRes.skills)) setSkills(skRes.skills);
      if (Array.isArray(candRes.candidates)) setCandidates(candRes.candidates);
      if (Array.isArray(memRes.memories)) setMemories(memRes.memories);
      if (Array.isArray(wRes.watchers)) setWatchers(wRes.watchers);
      if (tRes && typeof tRes.state === "string") setTakeover(tRes as TakeoverSnapshot);
      if (vpRes && typeof vpRes === "object") {
        if (typeof vpRes.wakeWordEnabled === "boolean") setWakeWordEnabled(vpRes.wakeWordEnabled);
        if (typeof vpRes.wakeWordModel === "string") setWakeWordModel(vpRes.wakeWordModel);
        if (vpRes.whisperMode === "auto" || vpRes.whisperMode === "on" || vpRes.whisperMode === "off") {
          setWhisperMode(vpRes.whisperMode);
        }
        if (typeof vpRes.whisperActive === "boolean") setWhisperActive(vpRes.whisperActive);
        if (
          vpRes.preferredPhoneMode === "bluetooth" ||
          vpRes.preferredPhoneMode === "cable" ||
          vpRes.preferredPhoneMode === "ask"
        ) {
          setPhoneMode(vpRes.preferredPhoneMode);
        }
        if (typeof vpRes.useScrcpy === "boolean") setUseScrcpy(vpRes.useScrcpy);
        if (typeof vpRes.enableFsTool === "boolean") setEnableFsTool(vpRes.enableFsTool);
        if (typeof vpRes.enableWebTool === "boolean") setEnableWebTool(vpRes.enableWebTool);
        if (typeof vpRes.firecrawlConfigured === "boolean") {
          setFirecrawlConfigured(vpRes.firecrawlConfigured);
        }
      }
    } catch {
      // Safe fallback outside Express API
    }
  }, []);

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

    void loadSkillsAndMeta();

    // Connect to local Python AI-Brain & Android Bridge only inside real Tauri desktop
    if (!isRealTauri()) {
      setNetworkMode("ONLINE");
      setAndroidConnected(false);
      return;
    }

    let ws: WebSocket | null = null;
    try {
      ws = new WebSocket("ws://127.0.0.1:8765");
      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data.type === "status_badge") {
            if (data.badge === "ONLINE" || data.badge === "OFFLINE") {
              setNetworkMode(data.badge);
            }
            if (typeof data.wake_word_enabled === "boolean") {
              setWakeWordEnabled(data.wake_word_enabled);
            }
            if (typeof data.wake_word_model === "string") {
              setWakeWordModel(data.wake_word_model);
            }
            if (
              data.whisper_mode === "auto" ||
              data.whisper_mode === "on" ||
              data.whisper_mode === "off"
            ) {
              setWhisperMode(data.whisper_mode);
            }
            if (typeof data.whisper_active === "boolean") {
              setWhisperActive(data.whisper_active);
            }
            if (
              data.preferred_phone_mode === "bluetooth" ||
              data.preferred_phone_mode === "cable" ||
              data.preferred_phone_mode === "ask"
            ) {
              setPhoneMode(data.preferred_phone_mode);
            }
            if (typeof data.use_scrcpy === "boolean") {
              setUseScrcpy(data.use_scrcpy);
            }
            if (typeof data.enable_fs_tool === "boolean") {
              setEnableFsTool(data.enable_fs_tool);
            }
            if (typeof data.enable_web_tool === "boolean") {
              setEnableWebTool(data.enable_web_tool);
            }
            if (typeof data.firecrawl_configured === "boolean") {
              setFirecrawlConfigured(data.firecrawl_configured);
            }
            if (data.phone_link && typeof data.phone_link.label === "string") {
              setPhoneStatus(data.phone_link.label);
            }
            if (typeof data.avatar_state === "string") {
              const s = data.avatar_state;
              if (s === "idle" || s === "listening" || s === "thinking" || s === "speaking" || s === "USER_CONTROL") {
                publishAvatarState(s);
              }
            }
          } else if (data.type === "phone_link_status") {
            if (typeof data.label === "string") setPhoneStatus(data.label);
            if (typeof data.connected === "boolean") setAndroidConnected(data.connected);
            if (typeof data.prompt === "string") setPhonePrompt(data.prompt);
          } else if (data.type === "phone_toast" && data.message) {
            setPhoneToast(String(data.message));
          } else if (data.type === "avatar_state" && typeof data.state === "string") {
            const s = data.state;
            if (s === "idle" || s === "listening" || s === "thinking" || s === "speaking" || s === "USER_CONTROL") {
              publishAvatarState(s);
            }
            if (s === "speaking" || s === "listening" || s === "idle") {
              setVoiceState(s);
            }
          } else if (data.type === "watcher_event" && data.message) {
            setWatcherAlert(String(data.message));
          } else if (data.type === "handoff_required" && data.message) {
            setSkillMsg(`Handoff needed: ${String(data.message)}`);
          }
        } catch {
          // ignore malformed event
        }
      };
      ws.onerror = () => setNetworkMode("OFFLINE");
      setBrainWs(ws);
    } catch {
      setNetworkMode("OFFLINE");
    }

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
            if (typeof data.phone_status === "string" && data.phone_status) {
              setPhoneStatus(data.phone_status);
            }
            if (
              data.preferred_phone_mode === "bluetooth" ||
              data.preferred_phone_mode === "cable" ||
              data.preferred_phone_mode === "ask"
            ) {
              setPhoneMode(data.preferred_phone_mode);
            }
            if (typeof data.use_scrcpy === "boolean") {
              setUseScrcpy(data.use_scrcpy);
            }
            if (typeof data.phone_prompt === "string") {
              setPhonePrompt(data.phone_prompt);
            }
            if (typeof data.phone_toast === "string" && data.phone_toast) {
              setPhoneToast(data.phone_toast);
            }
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
  }, [loadSkillsAndMeta]);

  const startAmberHalo = async (action = "Click Submit Button") => {
    try {
      const resp = await fetch(robotUrl("/takeover"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "countdown", action, countdown_secs: 3 }),
      });
      const data = (await resp.json()) as TakeoverSnapshot;
      setTakeover(data);
    } catch {
      setTakeover({
        state: "COUNTDOWN",
        halo_visible: true,
        countdown_remaining_ms: 3000,
        current_action: action,
        last_reason: "AI requesting control (3s countdown)",
        override_count: takeover.override_count,
      });
    }
  };

  const handleUserOverride = useCallback(async (reason: string) => {
    publishAvatarState("USER_CONTROL", reason);
    try {
      const resp = await fetch(robotUrl("/takeover"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "override", reason }),
      });
      const data = (await resp.json()) as TakeoverSnapshot;
      setTakeover(data);
    } catch {
      setTakeover((prev) => ({
        ...prev,
        state: "USER_CONTROL",
        halo_visible: false,
        current_action: null,
        last_reason: `USER_CONTROL: ${reason}`,
        override_count: prev.override_count + 1,
      }));
    }
    if (isRealTauri()) {
      await invoke("pc_robot_user_override", { reason }).catch(() => {});
    }
  }, []);

  const handleResetTakeover = useCallback(async () => {
    publishAvatarState("idle");
    try {
      const resp = await fetch(robotUrl("/takeover"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "reset" }),
      });
      const data = (await resp.json()) as TakeoverSnapshot;
      setTakeover(data);
    } catch {
      setTakeover(IDLE_TAKEOVER);
    }
    if (isRealTauri()) {
      await invoke("pc_robot_reset_takeover").catch(() => {});
    }
  }, []);

  const toggleAiCallAutoAnswer = () => {
    const next = !aiCallAutoAnswer;
    setAiCallAutoAnswer(next);
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) {
      bridgeWs.send(JSON.stringify({ type: "set_ai_call_auto_answer", enabled: next }));
    }
  };

  const cyclePhoneMode = async () => {
    const next: "bluetooth" | "cable" | "ask" =
      phoneMode === "bluetooth" ? "cable" : phoneMode === "cable" ? "ask" : "bluetooth";
    setPhoneMode(next);
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) {
      bridgeWs.send(JSON.stringify({ type: "set_phone_mode", mode: next }));
    }
    if (brainWs && brainWs.readyState === WebSocket.OPEN) {
      brainWs.send(JSON.stringify({ type: "set_phone_prefs", preferredPhoneMode: next }));
    }
    if (!isRealTauri()) {
      await fetch("/api/voice/prefs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preferredPhoneMode: next }),
      }).catch(() => {});
    }
  };

  const toggleUseScrcpy = async () => {
    const next = !useScrcpy;
    setUseScrcpy(next);
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) {
      bridgeWs.send(JSON.stringify({ type: "set_use_scrcpy", enabled: next }));
    }
    if (brainWs && brainWs.readyState === WebSocket.OPEN) {
      brainWs.send(JSON.stringify({ type: "set_phone_prefs", useScrcpy: next }));
    }
    if (!isRealTauri()) {
      await fetch("/api/voice/prefs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ useScrcpy: next }),
      }).catch(() => {});
    }
  };

  const cancelOrRejectCall = (reject: boolean) => {
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) {
      bridgeWs.send(
        JSON.stringify({ type: reject ? "reject_incoming_call" : "cancel_incoming_call", reject }),
      );
    }
    if (brainWs && brainWs.readyState === WebSocket.OPEN) {
      brainWs.send(JSON.stringify({ type: "cancel_incoming_call" }));
    }
    setPhoneToast(reject ? "Incoming call rejected." : "Auto-answer cancelled.");
  };

  const respondPhonePrompt = (enable: boolean) => {
    setPhonePrompt("");
    setAiCallAutoAnswer(enable);
    if (bridgeWs && bridgeWs.readyState === WebSocket.OPEN) {
      bridgeWs.send(JSON.stringify({ type: "confirm_phone_call_mode", enabled: enable }));
    }
  };

  const toggleWakeWord = async () => {
    const next = !wakeWordEnabled;
    setWakeWordEnabled(next);
    if (brainWs && brainWs.readyState === WebSocket.OPEN) {
      brainWs.send(JSON.stringify({ type: "set_wake_word", enabled: next }));
    }
    if (!isRealTauri()) {
      await fetch("/api/voice/prefs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wakeWordEnabled: next }),
      }).catch(() => {});
    }
  };

  const cycleWhisperMode = async () => {
    const next: "auto" | "on" | "off" =
      whisperMode === "auto" ? "on" : whisperMode === "on" ? "off" : "auto";
    setWhisperMode(next);
    const hour = new Date().getHours();
    setWhisperActive(next === "on" || (next === "auto" && hour >= 0 && hour < 6));
    if (brainWs && brainWs.readyState === WebSocket.OPEN) {
      brainWs.send(JSON.stringify({ type: "set_whisper_mode", mode: next }));
    }
    if (!isRealTauri()) {
      try {
        const resp = await fetch("/api/voice/prefs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ whisperMode: next }),
        });
        if (resp.ok) {
          const data = await resp.json();
          if (typeof data.whisperActive === "boolean") {
            setWhisperActive(data.whisperActive);
          }
        }
      } catch {
        // ignore in standalone preview
      }
    }
  };

  const toggleFsTool = async () => {
    const next = !enableFsTool;
    setEnableFsTool(next);
    if (brainWs && brainWs.readyState === WebSocket.OPEN) {
      brainWs.send(JSON.stringify({ type: "set_tool_prefs", enableFsTool: next }));
    }
    if (!isRealTauri()) {
      await fetch("/api/voice/prefs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enableFsTool: next }),
      }).catch(() => {});
    }
  };

  const toggleWebTool = async () => {
    const next = !enableWebTool;
    setEnableWebTool(next);
    if (brainWs && brainWs.readyState === WebSocket.OPEN) {
      brainWs.send(JSON.stringify({ type: "set_tool_prefs", enableWebTool: next }));
    }
    if (!isRealTauri()) {
      await fetch("/api/voice/prefs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enableWebTool: next }),
      }).catch(() => {});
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
      void loadAudit();
      void loadSkillsAndMeta();
    } else if (activeTab === "skills") {
      void loadSkillsAndMeta();
    }
  }, [activeTab, loadSkillsAndMeta]);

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

  const buildSelectedActions = () =>
    selectedIndices
      .map((i) => filteredAudit[i])
      .filter((e): e is AuditEntry => !!e && ["L0", "L1", "L2", "L3"].includes(e.level))
      .map((e) => {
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

  const replaySelected = async () => {
    const actions = buildSelectedActions();
    if (actions.length === 0) {
      setReplayMsg("Select one or more L0-L3 actions to replay.");
      return;
    }
    try {
      const res = await invoke<unknown[]>("pc_robot_replay_workflow", { actions });
      setReplayMsg(`Replayed ${res.length} step(s) successfully.`);
      void loadAudit();
    } catch (err) {
      setReplayMsg(`Replay halted: ${String(err)}`);
    }
  };

  const saveSelectedAsSkill = async () => {
    const name = skillNameInput.trim();
    const actions = buildSelectedActions();
    if (!name) {
      setReplayMsg("Enter a skill name first (e.g., morning setup).");
      return;
    }
    if (actions.length === 0) {
      setReplayMsg("Select one or more L0-L3 actions to save as a skill.");
      return;
    }
    try {
      const resp = await fetch(robotUrl("/skills"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, actions, trigger_phrases: [name.toLowerCase()] }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setReplayMsg(data.error || "Failed to save skill.");
        return;
      }
      setSkillNameInput("");
      setReplayMsg(`Saved voice skill '${data.skill.name}' (${actions.length} step(s)) to logs/skills.json!`);
      void loadSkillsAndMeta();
    } catch (err) {
      setReplayMsg(`Could not save skill: ${String(err)}`);
    }
  };

  const saveCandidateSkill = async (cand: SkillCandidate) => {
    try {
      const resp = await fetch(robotUrl("/skills"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: cand.suggested_name,
          actions: cand.actions,
          trigger_phrases: [cand.suggested_name.toLowerCase()],
        }),
      });
      if (resp.ok) {
        setReplayMsg(`Compiled '${cand.suggested_name}' into a reusable voice skill.`);
        void loadSkillsAndMeta();
      }
    } catch {
      // ignore
    }
  };

  const runSkillBySlug = async (slug: string, name: string) => {
    try {
      const resp = await fetch(robotUrl("/skills/run"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug }),
      });
      const data = await resp.json();
      if (resp.status === 423 || data.status === "USER_CONTROL") {
        setSkillMsg("Paused — USER_CONTROL is active. Click Allow AI first.");
        return;
      }
      if (!resp.ok) {
        setSkillMsg(data.error || "Skill run failed.");
        return;
      }
      setSkillMsg(`Ran '${name}' (${data.steps_executed} step(s)).`);
      void loadSkillsAndMeta();
    } catch (err) {
      setSkillMsg(String(err));
    }
  };

  const deleteSkillBySlug = async (slug: string) => {
    await fetch(robotUrl("/skills/delete"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug }),
    }).catch(() => {});
    void loadSkillsAndMeta();
  };

  const runDomInspect = async (preset?: "captcha") => {
    try {
      if (isRealTauri() && !preset) {
        const snap = await invoke<DomSnapshotView>("pc_robot_browser_dom", { max_elements: 80 });
        setDomView(snap);
        return;
      }
      const resp = await fetch("/api/robot/dom", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(preset ? { preset } : {}),
      });
      const data = (await resp.json()) as DomSnapshotView;
      setDomView(data);
    } catch (err) {
      setSkillMsg(`DOM inspection failed: ${String(err)}`);
    }
  };

  const testInstantRouter = async () => {
    if (!routerInput.trim()) return;
    try {
      const resp = await fetch("/api/robot/router", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: routerInput }),
      });
      const data = (await resp.json()) as RouterResult;
      setRouterResult(data);
    } catch (err) {
      setSkillMsg(String(err));
    }
  };

  const addLocalMemory = async () => {
    if (!memoryInput.trim()) return;
    await fetch("/api/robot/memory", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: memoryInput.trim(), kind: "preference", tags: "hud" }),
    }).catch(() => {});
    setMemoryInput("");
    void loadSkillsAndMeta();
  };

  const deleteLocalMemory = async (id: string) => {
    await fetch("/api/robot/memory/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    }).catch(() => {});
    void loadSkillsAndMeta();
  };

  const addWatcher = async () => {
    if (!watcherTarget.trim()) return;
    await fetch("/api/robot/watchers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "build_log",
        target: watcherTarget.trim(),
        pattern: "build succeeded|failed|error",
        message: "Build alert",
      }),
    }).catch(() => {});
    setWatcherTarget("");
    void loadSkillsAndMeta();
  };

  const deleteWatcher = async (id: string) => {
    await fetch("/api/robot/watchers/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    }).catch(() => {});
    void loadSkillsAndMeta();
  };

  return (
    <>
      <AmberTakeoverHalo
        status={takeover}
        onUserOverride={handleUserOverride}
        onReset={handleResetTakeover}
      />
      <div className="robot-hud-shell">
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
            <span>{watchingScreen ? "Watching" : "Paused"}</span>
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
                Replay
              </button>
              <button
                className={`hud-tab-btn ${activeTab === "skills" ? "active" : ""}`}
                onClick={() => setActiveTab("skills")}
              >
                Skills &amp; DOM
              </button>
              <button
                className={`hud-tab-btn ${activeTab === "settings" ? "active" : ""}`}
                onClick={() => setActiveTab("settings")}
              >
                Keys
              </button>
            </div>

            {activeTab === "live" && (
              <div style={{ fontSize: "12px", color: "#cbd5e1", lineHeight: 1.5 }}>
                <div>
                  <strong>v0.2.0:</strong> {networkMode} · <strong>Takeover:</strong>{" "}
                  <span style={{ color: takeover.state === "USER_CONTROL" ? "#34d399" : "#fbbf24" }}>
                    {takeover.state}
                  </span>
                </div>
                <div>
                  <strong>Emergency Stop:</strong> <code>Ctrl+Shift+X</code> · Or grab mouse/key anytime for{" "}
                  <code>USER_CONTROL</code>.
                </div>
                <div style={{ display: "flex", gap: "8px", marginTop: "10px", flexWrap: "wrap" }}>
                  <button
                    className="privacy-dot-btn"
                    style={{ borderColor: "rgba(245, 158, 11, 0.7)", color: "#fbbf24" }}
                    onClick={() => void startAmberHalo("Demo L1-L4 Action")}
                  >
                    Test Amber Halo (3s)
                  </button>
                  <span
                    className={`hud-badge ${
                      phoneStatus === "In Call" || phoneStatus === "Ringing" || androidConnected
                        ? "online"
                        : "offline"
                    }`}
                    title="Phone Link status (Bluetooth priority, Cable fallback)"
                  >
                    Phone: {phoneStatus}
                  </span>
                  <button
                    className="privacy-dot-btn"
                    onClick={() => void cyclePhoneMode()}
                    title="Phone Link mode: Bluetooth (default) / Cable / Ask"
                  >
                    <span>
                      Mode:{" "}
                      {phoneMode === "bluetooth"
                        ? "Bluetooth"
                        : phoneMode === "cable"
                          ? "Cable"
                          : "Ask"}
                    </span>
                  </button>
                  <button
                    className="privacy-dot-btn"
                    onClick={toggleAiCallAutoAnswer}
                    title="Toggle AI Call Auto-Answer"
                  >
                    <span className={`privacy-dot ${aiCallAutoAnswer ? "" : "paused"}`} />
                    <span>Auto-Answer: {aiCallAutoAnswer ? "On" : "Off"}</span>
                  </button>
                  <button
                    className="privacy-dot-btn"
                    onClick={() => void toggleUseScrcpy()}
                    title="Optional scrcpy screen mirror (off by default)"
                  >
                    <span className={`privacy-dot ${useScrcpy ? "" : "paused"}`} />
                    <span>scrcpy: {useScrcpy ? "On" : "Off"}</span>
                  </button>
                  {(phoneStatus === "Ringing" || phoneStatus === "In Call") && (
                    <button
                      className="privacy-dot-btn"
                      style={{ borderColor: "rgba(239,68,68,0.65)", color: "#fca5a5" }}
                      onClick={() => cancelOrRejectCall(true)}
                      title="Cancel auto-answer or reject incoming call"
                    >
                      <span>{phoneStatus === "Ringing" ? "Reject Call" : "End Call"}</span>
                    </button>
                  )}
                  <button
                    className="privacy-dot-btn"
                    onClick={() => void toggleWakeWord()}
                    title={`Wake Word model: ${wakeWordModel}`}
                  >
                    <span className={`privacy-dot ${wakeWordEnabled ? "" : "paused"}`} />
                    <span>Wake Word: {wakeWordEnabled ? "On" : "Off"}</span>
                  </button>
                  <button
                    className="privacy-dot-btn"
                    onClick={() => void cycleWhisperMode()}
                    title="Midnight Whisper Mode: Auto (00:00-06:00), On (35% vol), Off"
                  >
                    <span className={`privacy-dot ${whisperActive ? "" : "paused"}`} />
                    <span>
                      Whisper: {whisperMode === "auto" ? "Auto" : whisperMode === "on" ? "On" : "Off"}
                    </span>
                  </button>
                  <button
                    className="privacy-dot-btn"
                    onClick={() => void toggleFsTool()}
                    title="Local File Search (Desktop, Documents, Downloads)"
                  >
                    <span className={`privacy-dot ${enableFsTool ? "" : "paused"}`} />
                    <span>File Search: {enableFsTool ? "On" : "Off"}</span>
                  </button>
                  <button
                    className="privacy-dot-btn"
                    onClick={() => void toggleWebTool()}
                    title={
                      firecrawlConfigured
                        ? "Live Web Search & Scrape via Firecrawl"
                        : "Firecrawl API key not configured (set FIRECRAWL_API_KEY in .env)"
                    }
                  >
                    <span
                      className={`privacy-dot ${enableWebTool && firecrawlConfigured ? "" : "paused"}`}
                    />
                    <span>Web Search (Firecrawl): {enableWebTool ? "On" : "Off"}</span>
                  </button>
                </div>
                {phonePrompt && (
                  <div
                    style={{
                      marginTop: "8px",
                      padding: "6px 9px",
                      borderRadius: "8px",
                      background: "rgba(16,185,129,0.14)",
                      border: "1px solid rgba(16,185,129,0.45)",
                      color: "#a7f3d0",
                      fontSize: "11px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "8px",
                      flexWrap: "wrap",
                    }}
                  >
                    <span>{phonePrompt}</span>
                    <span style={{ display: "flex", gap: "6px" }}>
                      <button
                        className="privacy-dot-btn"
                        onClick={() => respondPhonePrompt(true)}
                      >
                        Enable
                      </button>
                      <button
                        className="privacy-dot-btn"
                        onClick={() => respondPhonePrompt(false)}
                      >
                        Not Now
                      </button>
                    </span>
                  </div>
                )}
                {phoneToast && !phonePrompt && (
                  <div
                    style={{
                      marginTop: "8px",
                      padding: "6px 9px",
                      borderRadius: "8px",
                      background: "rgba(56,189,248,0.12)",
                      border: "1px solid rgba(56,189,248,0.4)",
                      color: "#bae6fd",
                      fontSize: "11px",
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "8px",
                      whiteSpace: "pre-line",
                    }}
                  >
                    <span>{phoneToast}</span>
                    <button
                      className="privacy-dot-btn"
                      onClick={() => setPhoneToast("")}
                      style={{ padding: "0 6px" }}
                      title="Dismiss"
                    >
                      ×
                    </button>
                  </div>
                )}
                {watcherAlert && (
                  <div
                    style={{
                      marginTop: "8px",
                      padding: "6px 9px",
                      borderRadius: "8px",
                      background: "rgba(245,158,11,0.14)",
                      border: "1px solid rgba(245,158,11,0.45)",
                      color: "#fde68a",
                      fontSize: "11px",
                    }}
                  >
                    Watcher: {watcherAlert}
                  </div>
                )}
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
                        {entry.success ? "OK" : "GUARD"}
                      </span>
                    </label>
                  ))}
                </div>
                <button className="hud-primary-btn" onClick={replaySelected}>
                  Replay Workflow (Selected L0–L3)
                </button>
                <div style={{ display: "flex", gap: "6px", marginTop: "8px" }}>
                  <input
                    className="hud-input"
                    style={{ margin: 0, flex: 1 }}
                    placeholder="Skill name (e.g., morning setup)"
                    value={skillNameInput}
                    onChange={(e) => setSkillNameInput(e.target.value)}
                  />
                  <button
                    className="privacy-dot-btn"
                    style={{ borderColor: "rgba(52, 211, 153, 0.6)", color: "#34d399", whiteSpace: "nowrap" }}
                    onClick={() => void saveSelectedAsSkill()}
                  >
                    Save as Skill
                  </button>
                </div>
                {candidates.length > 0 && (
                  <div style={{ marginTop: "8px", fontSize: "11px", color: "#fbbf24" }}>
                    <strong>Auto-Compiled Routines (repeated ≥2×):</strong>
                    {candidates.map((c) => (
                      <div
                        key={c.signature}
                        style={{ display: "flex", gap: "6px", alignItems: "center", marginTop: "4px" }}
                      >
                        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          ({c.occurrences}×) {c.signature}
                        </span>
                        <button
                          className="hud-icon-btn"
                          onClick={() => void saveCandidateSkill(c)}
                        >
                          Save
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {replayMsg && (
                  <div style={{ marginTop: "6px", fontSize: "11px", color: "#94a3b8" }}>
                    {replayMsg}
                  </div>
                )}
              </div>
            )}

            {activeTab === "skills" && (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px", fontSize: "11px" }}>
                {/* Dual-Brain Instant Router */}
                <div>
                  <div style={{ color: "#94a3b8", fontWeight: 700 }}>Instant Router (&lt;50ms Local vs Groq)</div>
                  <div style={{ display: "flex", gap: "6px", marginTop: "3px" }}>
                    <input
                      className="hud-input"
                      style={{ margin: 0, flex: 1 }}
                      placeholder="Try: open chrome, volume up, or morning setup"
                      value={routerInput}
                      onChange={(e) => setRouterInput(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && void testInstantRouter()}
                    />
                    <button className="hud-icon-btn" onClick={() => void testInstantRouter()}>
                      Route
                    </button>
                  </div>
                  {routerResult && (
                    <div style={{ marginTop: "4px", color: routerResult.matched ? "#34d399" : "#38bdf8" }}>
                      [{routerResult.route} · {routerResult.latencyMs}ms] {routerResult.reply}
                    </div>
                  )}
                </div>

                {/* Saved Voice Skills */}
                <div>
                  <div style={{ color: "#94a3b8", fontWeight: 700 }}>
                    Saved Voice Skills (logs/skills.json · {skills.length})
                  </div>
                  <div className="audit-list" style={{ maxHeight: "90px", marginTop: "4px", marginBottom: 0 }}>
                    {skills.length === 0 && (
                      <div style={{ color: "#64748b" }}>Save steps in Replay tab to create a voice skill.</div>
                    )}
                    {skills.map((sk) => (
                      <div key={sk.slug} className="audit-row">
                        <span style={{ flex: 1, fontWeight: 700, color: "#e2e8f0" }}>
                          {sk.name} ({sk.actions.length} steps · {sk.run_count}×)
                        </span>
                        <button className="hud-icon-btn" onClick={() => void runSkillBySlug(sk.slug, sk.name)}>
                          Run
                        </button>
                        <button className="hud-icon-btn" onClick={() => void deleteSkillBySlug(sk.slug)}>
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Browser DOM Mode & CAPTCHA Handoff */}
                <div>
                  <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                    <button className="privacy-dot-btn" onClick={() => void runDomInspect()}>
                      Read Browser DOM
                    </button>
                    <button
                      className="privacy-dot-btn"
                      style={{ borderColor: "rgba(251,191,36,0.6)", color: "#fbbf24" }}
                      onClick={() => void runDomInspect("captcha")}
                    >
                      Test CAPTCHA Handoff
                    </button>
                  </div>
                  {domView && (
                    <div
                      style={{
                        marginTop: "5px",
                        padding: "6px 8px",
                        borderRadius: "8px",
                        background: "rgba(15,23,42,0.88)",
                        border: "1px solid rgba(148,163,184,0.22)",
                      }}
                    >
                      <div style={{ color: "#38bdf8", fontWeight: 700 }}>
                        {domView.browser_name} · {domView.window_title} ({domView.elements.length} elements)
                      </div>
                      {domView.handoff.needed && (
                        <div style={{ color: "#fbbf24", marginTop: "3px", fontWeight: 700 }}>
                          HANDOFF ({domView.handoff.reason.toUpperCase()}): {domView.handoff.message}
                        </div>
                      )}
                      <div style={{ color: "#cbd5e1", marginTop: "3px", maxHeight: "64px", overflowY: "auto" }}>
                        {domView.elements.map((el) => (
                          <div key={el.index}>
                            [{el.role}] {el.text}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Local Memory & Background Watchers */}
                <div style={{ display: "flex", gap: "6px" }}>
                  <input
                    className="hud-input"
                    style={{ margin: 0, flex: 1 }}
                    placeholder="Remember preference..."
                    value={memoryInput}
                    onChange={(e) => setMemoryInput(e.target.value)}
                  />
                  <button className="hud-icon-btn" onClick={() => void addLocalMemory()}>
                    Save
                  </button>
                </div>
                {memories.slice(0, 3).map((m) => (
                  <div key={m.id} className="audit-row">
                    <span style={{ flex: 1, color: "#cbd5e1" }}>[mem] {m.content}</span>
                    <button className="hud-icon-btn" onClick={() => void deleteLocalMemory(m.id)}>
                      ×
                    </button>
                  </div>
                ))}

                <div style={{ display: "flex", gap: "6px" }}>
                  <input
                    className="hud-input"
                    style={{ margin: 0, flex: 1 }}
                    placeholder="Watch build log path..."
                    value={watcherTarget}
                    onChange={(e) => setWatcherTarget(e.target.value)}
                  />
                  <button className="hud-icon-btn" onClick={() => void addWatcher()}>
                    Watch
                  </button>
                </div>
                {watchers.slice(0, 3).map((w) => (
                  <div key={w.id} className="audit-row">
                    <span style={{ flex: 1, color: "#cbd5e1" }}>[watch] {w.target}</span>
                    <button className="hud-icon-btn" onClick={() => void deleteWatcher(w.id)}>
                      ×
                    </button>
                  </div>
                ))}

                {skillMsg && <div style={{ color: "#34d399" }}>{skillMsg}</div>}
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
    </>
  );
};
