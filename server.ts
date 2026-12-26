import express from "express";
import type { Request, Response } from "express";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load local .env if present without failing when missing or empty.
const envFilePath = path.resolve(__dirname, ".env");
if (fs.existsSync(envFilePath) && typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile(envFilePath);
  } catch {
    // Ignore malformed or unreadable .env files in preview containers.
  }
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

const DEFAULT_WHISPER_MODEL = "whisper-large-v3-turbo";
const DEFAULT_KOKORO_VOICE = "af_heart";
const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434";
const DEFAULT_OLLAMA_MODEL = "qwen2.5:3b";
const DEFAULT_KOKORO_BASE_URL = "http://localhost:8880";
const DEFAULT_PC_ROBOT_BRIDGE_URL = "http://127.0.0.1:9420";
const DEFAULT_WAKE_WORD_MODEL = "hey_jarvis";
const DEFAULT_WAKE_WORD_THRESHOLD = 0.55;
const DEFAULT_WHISPER_MODE = "auto";
const DEFAULT_WHISPER_VOLUME = 0.35;
const WAKE_WORD_MODEL_PATTERN = /^[a-zA-Z0-9_./\\-]{1,120}$/;

type WhisperMode = "auto" | "on" | "off";
type PhoneMode = "bluetooth" | "cable" | "ask";

const DEFAULT_PHONE_MODE: PhoneMode = "bluetooth";
const DEFAULT_AUTO_ANSWER_DELAY_SEC = 2;

function normalizePhoneMode(value: unknown, fallback: PhoneMode = DEFAULT_PHONE_MODE): PhoneMode {
  const raw = String(value ?? "").trim().toLowerCase();
  if (raw === "bluetooth" || raw === "cable" || raw === "ask") return raw;
  return fallback;
}

interface VoicePrefs {
  wakeWordEnabled: boolean;
  wakeWordModel: string;
  wakeWordThreshold: number;
  whisperMode: WhisperMode;
  whisperVolume: number;
  autoConnectPhone: boolean;
  preferredPhoneMode: PhoneMode;
  autoAnswerDelaySec: number;
  useScrcpy: boolean;
  enableFsTool: boolean;
  enableWebTool: boolean;
  allowedRoots?: string[];
}

const GROQ_CHAT_MODELS = [
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
  "qwen/qwen3.8-27b",
] as const;

const VOICE_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_AUDIO_MIMES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp4",
  "audio/flac",
  "audio/m4a",
  "audio/aac",
]);

function readOptionalEnv(name: string, fallback: string): string {
  const value = process.env[name];
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function normalizeV1Base(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

const CUSTOM_AI_PATH = path.join(__dirname, "logs", "custom_ai_providers.json");

type AiStageKey = "chat" | "stt" | "tts";

interface CustomStageConfig {
  enabled: boolean;
  preset: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  voice?: string;
}

interface CustomAiProvidersConfig {
  chat: CustomStageConfig;
  stt: CustomStageConfig;
  tts: CustomStageConfig;
}

function defaultCustomAiConfig(): CustomAiProvidersConfig {
  return {
    chat: {
      enabled: Boolean(process.env.CUSTOM_CHAT_BASE_URL),
      preset: "custom",
      baseUrl: (process.env.CUSTOM_CHAT_BASE_URL ?? "").trim(),
      apiKey: (process.env.CUSTOM_CHAT_API_KEY ?? "").trim(),
      model: (process.env.CUSTOM_CHAT_MODEL ?? "").trim(),
    },
    stt: {
      enabled: Boolean(process.env.CUSTOM_STT_BASE_URL),
      preset: "custom",
      baseUrl: (process.env.CUSTOM_STT_BASE_URL ?? "").trim(),
      apiKey: (process.env.CUSTOM_STT_API_KEY ?? "").trim(),
      model: (process.env.CUSTOM_STT_MODEL ?? "whisper-1").trim(),
    },
    tts: {
      enabled: Boolean(process.env.CUSTOM_TTS_BASE_URL),
      preset: "custom",
      baseUrl: (process.env.CUSTOM_TTS_BASE_URL ?? "").trim(),
      apiKey: (process.env.CUSTOM_TTS_API_KEY ?? "").trim(),
      model: (process.env.CUSTOM_TTS_MODEL ?? "tts-1").trim(),
      voice: (process.env.CUSTOM_TTS_VOICE ?? DEFAULT_KOKORO_VOICE).trim(),
    },
  };
}

function loadCustomAiConfig(): CustomAiProvidersConfig {
  const defaults = defaultCustomAiConfig();
  try {
    if (!fs.existsSync(CUSTOM_AI_PATH)) return defaults;
    const raw = JSON.parse(fs.readFileSync(CUSTOM_AI_PATH, "utf8")) as Partial<CustomAiProvidersConfig>;
    const mergeStage = (def: CustomStageConfig, inc?: Partial<CustomStageConfig>): CustomStageConfig => ({
      enabled: typeof inc?.enabled === "boolean" ? inc.enabled : def.enabled,
      preset: typeof inc?.preset === "string" && inc.preset.trim() ? inc.preset.trim().slice(0, 40) : def.preset,
      baseUrl: typeof inc?.baseUrl === "string" ? inc.baseUrl.trim().slice(0, 300) : def.baseUrl,
      apiKey: typeof inc?.apiKey === "string" ? inc.apiKey.trim().slice(0, 500) : def.apiKey,
      model: typeof inc?.model === "string" ? inc.model.trim().slice(0, 160) : def.model,
      voice: typeof inc?.voice === "string" ? inc.voice.trim().slice(0, 80) : def.voice,
    });
    return {
      chat: mergeStage(defaults.chat, raw.chat),
      stt: mergeStage(defaults.stt, raw.stt),
      tts: mergeStage(defaults.tts, raw.tts),
    };
  } catch {
    return defaults;
  }
}

function sanitizeCustomAiForClient(cfg: CustomAiProvidersConfig) {
  const mask = (s: CustomStageConfig) => ({
    enabled: s.enabled,
    preset: s.preset,
    baseUrl: s.baseUrl,
    hasApiKey: s.apiKey.length > 0,
    apiKeyPreview: s.apiKey.length > 8 ? `${s.apiKey.slice(0, 4)}...${s.apiKey.slice(-4)}` : s.apiKey.length > 0 ? "****" : "",
    model: s.model,
    voice: s.voice ?? "",
  });
  return {
    chat: mask(cfg.chat),
    stt: mask(cfg.stt),
    tts: mask(cfg.tts),
  };
}

function getRuntimeConfig() {
  const groqApiKey = (process.env.GROQ_API_KEY ?? "").trim();
  return {
    groqApiKey,
    whisperModel: readOptionalEnv("WHISPER_MODEL", DEFAULT_WHISPER_MODEL),
    kokoroVoice: readOptionalEnv("KOKORO_VOICE", DEFAULT_KOKORO_VOICE),
    ollamaBaseUrl: readOptionalEnv("OLLAMA_BASE_URL", DEFAULT_OLLAMA_BASE_URL),
    ollamaModel: readOptionalEnv("OLLAMA_MODEL", DEFAULT_OLLAMA_MODEL),
    kokoroBaseUrl: readOptionalEnv("KOKORO_BASE_URL", DEFAULT_KOKORO_BASE_URL),
    pcRobotBridgeUrl: readOptionalEnv(
      "PC_ROBOT_BRIDGE_URL",
      DEFAULT_PC_ROBOT_BRIDGE_URL,
    ),
    firecrawlApiKey: (process.env.FIRECRAWL_API_KEY ?? "").trim(),
  };
}

function extensionForMime(mime: string): string {
  const lower = mime.toLowerCase().split(";")[0]?.trim() ?? "";
  if (lower.includes("ogg")) return "ogg";
  if (lower.includes("wav")) return "wav";
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  if (lower.includes("mp4") || lower.includes("m4a")) return "m4a";
  if (lower.includes("flac")) return "flac";
  return "webm";
}

function sanitizeHistory(
  raw: unknown,
): Array<{ role: "user" | "assistant"; content: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const item of raw.slice(-16)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const role = record.role;
    const content = record.content;
    if (
      (role === "user" || role === "assistant") &&
      typeof content === "string" &&
      content.trim().length > 0
    ) {
      out.push({ role, content: content.slice(0, 4000) });
    }
  }
  return out;
}

const app = express();
app.disable("x-powered-by");

// Health endpoint
app.get("/api/health", (_req: Request, res: Response) => {
  res.json({ ok: true });
});

// Check available avatar video loops (prevents 404 console noise for optional talking loops).
app.get("/api/avatars/status", (_req: Request, res: Response) => {
  const dirs = [
    path.resolve(__dirname, "desktop-app", "public", "avatars"),
    path.resolve(__dirname, "public", "avatars"),
  ];
  const exists = (filename: string) =>
    dirs.some((d) => fs.existsSync(path.join(d, filename)));
  res.json({
    femaleIdle: exists("female_idle.mp4"),
    maleIdle: exists("male_idle.mp4"),
    femaleTalking: exists("female_talking.mp4"),
    maleTalking: exists("male_talking.mp4"),
  });
});

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function normalizeWhisperMode(value: unknown, fallback: WhisperMode = DEFAULT_WHISPER_MODE): WhisperMode {
  const s = String(value ?? "").trim().toLowerCase();
  if (s === "auto" || s === "on" || s === "off") return s;
  return fallback;
}

function parseBoolEnv(name: string, fallback: boolean): boolean {
  const s = (process.env[name] ?? "").trim().toLowerCase();
  if (s === "1" || s === "true" || s === "yes" || s === "on") return true;
  if (s === "0" || s === "false" || s === "no" || s === "off") return false;
  return fallback;
}

function getDefaultVoicePrefs(): VoicePrefs {
  const rawModel = readOptionalEnv("WAKE_WORD_MODEL", DEFAULT_WAKE_WORD_MODEL);
  return {
    wakeWordEnabled: parseBoolEnv("WAKE_WORD_ENABLED", true),
    wakeWordModel: WAKE_WORD_MODEL_PATTERN.test(rawModel) ? rawModel : DEFAULT_WAKE_WORD_MODEL,
    wakeWordThreshold: Number(
      clampNumber(process.env.WAKE_WORD_THRESHOLD, 0.1, 0.99, DEFAULT_WAKE_WORD_THRESHOLD).toFixed(2),
    ),
    whisperMode: normalizeWhisperMode(process.env.WHISPER_MODE, DEFAULT_WHISPER_MODE),
    whisperVolume: Number(
      clampNumber(process.env.WHISPER_VOLUME, 0.05, 1.0, DEFAULT_WHISPER_VOLUME).toFixed(2),
    ),
    autoConnectPhone: parseBoolEnv("AUTO_CONNECT_PHONE", true),
    preferredPhoneMode: normalizePhoneMode(process.env.PREFERRED_PHONE_MODE, DEFAULT_PHONE_MODE),
    autoAnswerDelaySec: Math.round(
      clampNumber(process.env.AUTO_ANSWER_DELAY_SEC, 0, 15, DEFAULT_AUTO_ANSWER_DELAY_SEC),
    ),
    useScrcpy: parseBoolEnv("USE_SCRCPY", false),
    enableFsTool: parseBoolEnv("ENABLE_FS_TOOL", true),
    enableWebTool: parseBoolEnv("ENABLE_WEB_TOOL", true),
  };
}

function computeWhisperProfile(prefs: VoicePrefs) {
  const hour = new Date().getHours();
  const whisperActive =
    prefs.whisperMode === "on" || (prefs.whisperMode === "auto" && hour >= 0 && hour < 6);
  const volume = whisperActive ? Number(clampNumber(prefs.whisperVolume, 0.05, 1.0, DEFAULT_WHISPER_VOLUME).toFixed(2)) : 1.0;
  const rate = whisperActive ? 0.88 : 1.0;
  const kokoroSpeed = whisperActive ? 0.9 : 1.0;
  return {
    ...prefs,
    whisperActive,
    volume,
    rate,
    kokoroSpeed,
  };
}

function loadVoicePrefs(): VoicePrefs {
  const defaults = getDefaultVoicePrefs();
  try {
    if (!fs.existsSync(VOICE_PREFS_FILE)) return defaults;
    const raw = JSON.parse(fs.readFileSync(VOICE_PREFS_FILE, "utf8")) as Record<string, unknown>;
    const rawModel = typeof raw.wakeWordModel === "string" ? raw.wakeWordModel.trim() : "";
    return {
      wakeWordEnabled: typeof raw.wakeWordEnabled === "boolean" ? raw.wakeWordEnabled : defaults.wakeWordEnabled,
      wakeWordModel: WAKE_WORD_MODEL_PATTERN.test(rawModel) ? rawModel : defaults.wakeWordModel,
      wakeWordThreshold: Number(clampNumber(raw.wakeWordThreshold, 0.1, 0.99, defaults.wakeWordThreshold).toFixed(2)),
      whisperMode: normalizeWhisperMode(raw.whisperMode, defaults.whisperMode),
      whisperVolume: Number(clampNumber(raw.whisperVolume, 0.05, 1.0, defaults.whisperVolume).toFixed(2)),
      autoConnectPhone:
        typeof raw.autoConnectPhone === "boolean" ? raw.autoConnectPhone : defaults.autoConnectPhone,
      preferredPhoneMode: normalizePhoneMode(raw.preferredPhoneMode, defaults.preferredPhoneMode),
      autoAnswerDelaySec: Math.round(
        clampNumber(raw.autoAnswerDelaySec, 0, 15, defaults.autoAnswerDelaySec),
      ),
      useScrcpy: typeof raw.useScrcpy === "boolean" ? raw.useScrcpy : defaults.useScrcpy,
      enableFsTool: typeof raw.enableFsTool === "boolean" ? raw.enableFsTool : defaults.enableFsTool,
      enableWebTool: typeof raw.enableWebTool === "boolean" ? raw.enableWebTool : defaults.enableWebTool,
      ...(Array.isArray(raw.allowedRoots)
        ? {
            allowedRoots: raw.allowedRoots
              .map((p) => String(p ?? "").trim())
              .filter(Boolean)
              .slice(0, 10),
          }
        : {}),
    };
  } catch {
    return defaults;
  }
}

// Safe runtime configuration status (never returns API keys or secrets).
app.get("/api/config/status", (_req: Request, res: Response) => {
  const cfg = getRuntimeConfig();
  const voice = computeWhisperProfile(loadVoicePrefs());
  res.json({
    groqConfigured: cfg.groqApiKey.length > 0,
    groqPrimaryModel: GROQ_CHAT_MODELS[0],
    groqFallbackModel: GROQ_CHAT_MODELS[1],
    whisperModel: cfg.whisperModel,
    kokoroVoice: cfg.kokoroVoice,
    ollamaModel: cfg.ollamaModel,
    ollamaConfigured: cfg.ollamaBaseUrl.length > 0,
    kokoroConfigured: cfg.kokoroBaseUrl.length > 0,
    pcRobotBridgeConfigured: cfg.pcRobotBridgeUrl.length > 0,
    wakeWordEnabled: voice.wakeWordEnabled,
    wakeWordModel: voice.wakeWordModel,
    wakeWordThreshold: voice.wakeWordThreshold,
    whisperMode: voice.whisperMode,
    whisperVolume: voice.whisperVolume,
    whisperActive: voice.whisperActive,
    autoConnectPhone: voice.autoConnectPhone,
    preferredPhoneMode: voice.preferredPhoneMode,
    autoAnswerDelaySec: voice.autoAnswerDelaySec,
    useScrcpy: voice.useScrcpy,
    enableFsTool: voice.enableFsTool,
    enableWebTool: voice.enableWebTool,
    firecrawlConfigured: cfg.firecrawlApiKey.length > 0,
  });
});

// Wake Word & Midnight Whisper Mode preferences (persisted in logs/voice_prefs.json)
app.get("/api/voice/prefs", (_req: Request, res: Response) => {
  const cfg = getRuntimeConfig();
  res.json({
    ...computeWhisperProfile(loadVoicePrefs()),
    firecrawlConfigured: cfg.firecrawlApiKey.length > 0,
  });
});

app.post(
  "/api/voice/prefs",
  express.json({ limit: "32kb" }),
  (req: Request, res: Response) => {
    const current = loadVoicePrefs();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawModel = typeof body.wakeWordModel === "string" ? body.wakeWordModel.trim() : "";
    if (rawModel && !WAKE_WORD_MODEL_PATTERN.test(rawModel)) {
      res.status(400).json({ error: "Invalid wake word model name or path." });
      return;
    }
    const next: VoicePrefs = {
      wakeWordEnabled:
        typeof body.wakeWordEnabled === "boolean" ? body.wakeWordEnabled : current.wakeWordEnabled,
      wakeWordModel: rawModel || current.wakeWordModel,
      wakeWordThreshold:
        body.wakeWordThreshold !== undefined
          ? Number(clampNumber(body.wakeWordThreshold, 0.1, 0.99, current.wakeWordThreshold).toFixed(2))
          : current.wakeWordThreshold,
      whisperMode:
        body.whisperMode !== undefined
          ? normalizeWhisperMode(body.whisperMode, current.whisperMode)
          : current.whisperMode,
      whisperVolume:
        body.whisperVolume !== undefined
          ? Number(clampNumber(body.whisperVolume, 0.05, 1.0, current.whisperVolume).toFixed(2))
          : current.whisperVolume,
      autoConnectPhone:
        typeof body.autoConnectPhone === "boolean"
          ? body.autoConnectPhone
          : current.autoConnectPhone,
      preferredPhoneMode:
        body.preferredPhoneMode !== undefined
          ? normalizePhoneMode(body.preferredPhoneMode, current.preferredPhoneMode)
          : current.preferredPhoneMode,
      autoAnswerDelaySec:
        body.autoAnswerDelaySec !== undefined
          ? Math.round(clampNumber(body.autoAnswerDelaySec, 0, 15, current.autoAnswerDelaySec))
          : current.autoAnswerDelaySec,
      useScrcpy: typeof body.useScrcpy === "boolean" ? body.useScrcpy : current.useScrcpy,
      enableFsTool:
        typeof body.enableFsTool === "boolean" ? body.enableFsTool : current.enableFsTool,
      enableWebTool:
        typeof body.enableWebTool === "boolean" ? body.enableWebTool : current.enableWebTool,
      ...(current.allowedRoots ? { allowedRoots: current.allowedRoots } : {}),
    };
    writeJsonAtomic(VOICE_PREFS_FILE, next);
    const cfg = getRuntimeConfig();
    res.json({
      ...computeWhisperProfile(next),
      firecrawlConfigured: cfg.firecrawlApiKey.length > 0,
    });
  },
);

// Custom AI Providers for Every Stage (Chat/Brain, STT, TTS) — stored locally in gitignored logs/
app.get("/api/custom-ai/config", (_req: Request, res: Response) => {
  res.json(sanitizeCustomAiForClient(loadCustomAiConfig()));
});

app.post(
  "/api/custom-ai/config",
  express.json({ limit: "64kb" }),
  (req: Request, res: Response) => {
    const current = loadCustomAiConfig();
    const body = (req.body ?? {}) as Record<string, Partial<CustomStageConfig> & { clearApiKey?: boolean }>;
    const stages: AiStageKey[] = ["chat", "stt", "tts"];
    const next: CustomAiProvidersConfig = { ...current };
    for (const st of stages) {
      const inc = body[st];
      if (!inc || typeof inc !== "object") continue;
      const prev = current[st];
      const newKey = inc.clearApiKey
        ? ""
        : typeof inc.apiKey === "string" && inc.apiKey.trim().length > 0
          ? inc.apiKey.trim().slice(0, 500)
          : prev.apiKey;
      next[st] = {
        enabled: typeof inc.enabled === "boolean" ? inc.enabled : prev.enabled,
        preset: typeof inc.preset === "string" && inc.preset.trim() ? inc.preset.trim().slice(0, 40) : prev.preset,
        baseUrl: typeof inc.baseUrl === "string" ? inc.baseUrl.trim().slice(0, 300) : prev.baseUrl,
        apiKey: newKey,
        model: typeof inc.model === "string" ? inc.model.trim().slice(0, 160) : prev.model,
        voice: typeof inc.voice === "string" ? inc.voice.trim().slice(0, 80) : prev.voice,
      };
    }
    try {
      fs.mkdirSync(path.dirname(CUSTOM_AI_PATH), { recursive: true });
      fs.writeFileSync(CUSTOM_AI_PATH, JSON.stringify(next, null, 2), "utf8");
      res.json({ ok: true, config: sanitizeCustomAiForClient(next) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Failed to save custom AI config." });
    }
  },
);

app.post(
  "/api/custom-ai/models",
  express.json({ limit: "32kb" }),
  async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { stage?: AiStageKey; baseUrl?: string; apiKey?: string };
    const saved = loadCustomAiConfig();
    const stage: AiStageKey = body.stage === "stt" || body.stage === "tts" ? body.stage : "chat";
    const baseUrl = (body.baseUrl ?? saved[stage].baseUrl ?? "").trim();
    const apiKey = (body.apiKey ?? "").trim() || saved[stage].apiKey;
    if (!baseUrl) {
      res.status(400).json({ error: "Enter a Base URL first (e.g. http://127.0.0.1:11434/v1 or https://api.openai.com/v1)." });
      return;
    }
    try {
      const headers: Record<string, string> = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const upstream = await fetch(`${normalizeV1Base(baseUrl)}/models`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!upstream.ok) {
        res.status(502).json({ error: `Provider returned HTTP ${upstream.status}` });
        return;
      }
      const data = (await upstream.json()) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string; name?: string }> };
      const ids = (data.data ?? data.models ?? [])
        .map((m) => (m.id ?? m.name ?? "").trim())
        .filter((id) => id.length > 0);
      res.json({ ok: true, models: Array.from(new Set(ids)).sort() });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : "Could not reach provider /models endpoint." });
    }
  },
);

// Check whether local Kokoro-FastAPI server is reachable (never hangs or throws).
app.get("/api/tts/status", async (_req: Request, res: Response) => {
  const cfg = getRuntimeConfig();
  const endpoint = `${normalizeV1Base(cfg.kokoroBaseUrl)}/models`;
  try {
    const upstream = await fetch(endpoint, {
      method: "GET",
      signal: AbortSignal.timeout(1500),
    });
    res.json({
      available: upstream.ok,
      voice: cfg.kokoroVoice,
      engine: upstream.ok ? "kokoro" : "browser",
    });
  } catch {
    res.json({
      available: false,
      voice: cfg.kokoroVoice,
      engine: "browser",
    });
  }
});

// ---------- Full-Stack Windows PC Assistant Tools ----------
const BLOCKED_PATH_SEGMENTS = ["\\windows\\", "\\program files", "\\system32", ".env", "credentials.json"];
const BLOCKED_CMD_PATTERNS = [
  /\bformat\b/i,
  /\bdiskpart\b/i,
  /\bbcdedit\b/i,
  /\bshutdown\b/i,
  /\breg\s+delete\b/i,
  /rmdir\s+\/s/i,
  /del\s+\/s\s+\/q/i,
  /remove-item\s+.*-recurse.*c:\\/i,
];

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

function fuzzyMatchKey(query: string, keys: string[]): string | null {
  const q = query.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!q) return null;
  let bestKey: string | null = null;
  let bestDist = Infinity;
  for (const k of keys) {
    const kn = k.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (kn === q) return k;
    const maxDist = kn.length <= 5 ? 1 : 2;
    const d = levenshtein(q, kn);
    if (d <= maxDist && d < bestDist) {
      bestDist = d;
      bestKey = k;
    }
  }
  return bestKey;
}

function normalizeVoicePrompt(raw: string): string {
  const typoMap: Array<[RegExp, string]> = [
    [/\b(vlustack|bluestack|blustack|bluestaks)\b/gi, "BlueStacks"],
    [/\b(beowser|brouser|browsr|brower)\b/gi, "Chrome browser"],
    [/\b(choreme|chorme|crom|chrme)\b/gi, "Chrome"],
    [/\b(notpad|notepd|notepade)\b/gi, "Notepad"],
    [/\b(linkdin|linkedn)\b/gi, "LinkedIn"],
    [/\b(fasbook|fecbook|facbook)\b/gi, "Facebook"],
    [/\b(utube|youtub|youtbe)\b/gi, "YouTube"],
    [/\b(whatsap|watsapp|whatapp)\b/gi, "WhatsApp"],
  ];
  let out = raw;
  for (const [re, rep] of typoMap) {
    out = out.replace(re, rep);
  }
  return out;
}

async function tryLocalPcIntentFallback(prompt: string): Promise<{ reply: string; toolsUsed: string[] } | null> {
  const clean = prompt.trim().replace(/[.?!]+$/, "");
  const lower = clean.toLowerCase();
  if (/^(open|launch|start)\s+(.+)$/i.test(clean)) {
    const target = clean.replace(/^(open|launch|start)\s+(my\s+)?/i, "").trim();
    if (/bluestacks/i.test(target)) {
      await executePcTool("bluestacks_control", { action: "open" });
      return { reply: "Opened BlueStacks 5.", toolsUsed: ["bluestacks_control"] };
    }
    const res = await executePcTool("open_app_or_url", { target });
    return { reply: `Opened ${target}.`, toolsUsed: ["open_app_or_url", res] };
  }
  if (/\bplay\b/i.test(lower)) {
    const query = clean.replace(/.*?\bplay\b\s*/i, "").trim() || "dj hindi song";
    await executePcTool("chrome_control", { action: "youtube_play", value: query });
    return { reply: `Playing "${query}" in Chrome.`, toolsUsed: ["chrome_control"] };
  }
  if (/\bnew tab\b/i.test(lower)) {
    await executePcTool("chrome_control", { action: "new_tab" });
    return { reply: "Opened a new tab in Chrome.", toolsUsed: ["chrome_control"] };
  }
  if (/\bclose tab\b/i.test(lower)) {
    await executePcTool("chrome_control", { action: "close_tab" });
    return { reply: "Closed the current Chrome tab.", toolsUsed: ["chrome_control"] };
  }
  return null;
}

function resolvePcPath(rawPath: string): string {
  const home = os.homedir();
  const trimmed = String(rawPath || "").trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === "home" || lower === "~") return home;
  if (lower === "downloads" || lower === "download") return path.join(home, "Downloads");
  if (lower === "desktop") return path.join(home, "Desktop");
  if (lower === "documents" || lower === "docs") return path.join(home, "Documents");
  if (lower === "workspace" || lower === "project") return __dirname;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(__dirname, trimmed);
}

function isBlockedPcPath(resolved: string): boolean {
  const norm = resolved.toLowerCase();
  return BLOCKED_PATH_SEGMENTS.some((seg) => norm.includes(seg));
}

const PC_ASSISTANT_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_directory",
      description: "List files in a folder ('downloads','desktop','documents','workspace', or path).",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file_text",
      description: "Read a local text file.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "write_or_edit_file",
      description: "Write or append to a local file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
          mode: { type: "string", enum: ["overwrite", "append"] },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_live_screen",
      description: "Read active window title, open windows, and visible UI controls with (x,y) coordinates.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "chrome_control",
      description: "Control Chrome: open_url, search, youtube_search, youtube_play (play song/video), new_tab, close_tab, reopen_tab, next_tab, prev_tab, refresh, back, forward, find_in_page, scroll_down, scroll_up, downloads, history, incognito, focus.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "open_url", "search", "youtube_search", "youtube_play",
              "new_tab", "close_tab", "reopen_tab", "next_tab", "prev_tab",
              "refresh", "back", "forward", "find_in_page",
              "scroll_down", "scroll_up", "downloads", "history", "incognito", "focus",
            ],
          },
          value: { type: "string", description: "URL, search query, or song name." },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bluestacks_control",
      description: "Control BlueStacks 5 Android emulator: open, list_games, or launch_game (e.g. game_name='any' or 'free fire').",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["open", "list_games", "launch_game"] },
          game_name: { type: "string" },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "window_control",
      description: "Focus, minimize, maximize, restore, or close a Windows window.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["focus", "minimize", "maximize", "restore", "close"] },
          title_or_process: { type: "string" },
        },
        required: ["action", "title_or_process"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "click_ui_element",
      description: "Click a visible button/link/tab/field by name.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          window_title: { type: "string" },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "open_app_or_url",
      description: "Open any website URL or Windows app/folder.",
      parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
    },
  },
  {
    type: "function",
    function: {
      name: "control_pc_input",
      description: "Type text, send keys, mouse_click(x,y), or scroll(delta).",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["type_text", "send_keys", "mouse_click", "scroll"] },
          text: { type: "string" },
          press_enter: { type: "boolean" },
          x: { type: "number" },
          y: { type: "number" },
          delta: { type: "number" },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_pc_command",
      description: "General Windows PowerShell fallback for ANY OS task not covered by other tools (destructive commands blocked).",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
  },
];

async function executePcTool(name: string, args: Record<string, unknown>): Promise<string> {
  try {
    if (name === "list_directory") {
      const target = resolvePcPath(String(args.path ?? "downloads"));
      if (isBlockedPcPath(target)) return JSON.stringify({ error: "Access to system/secret path is blocked." });
      if (!fs.existsSync(target)) return JSON.stringify({ error: `Folder not found: ${target}` });
      const entries = fs.readdirSync(target, { withFileTypes: true }).slice(0, 80).map((d) => {
        const full = path.join(target, d.name);
        let size = 0;
        let mtime = "";
        try {
          const st = fs.statSync(full);
          size = st.size;
          mtime = st.mtime.toISOString().slice(0, 16).replace("T", " ");
        } catch {
          // ignore stat errors
        }
        return {
          name: d.name,
          type: d.isDirectory() ? "dir" : "file",
          size_bytes: size,
          modified: mtime,
        };
      });
      return JSON.stringify({ path: target, count: entries.length, entries });
    }

    if (name === "read_file_text") {
      const target = resolvePcPath(String(args.path ?? ""));
      if (isBlockedPcPath(target)) return JSON.stringify({ error: "Access to system/secret path is blocked." });
      if (!fs.existsSync(target)) return JSON.stringify({ error: `File not found: ${target}` });
      const raw = fs.readFileSync(target, "utf8");
      const truncated = raw.length > 24000;
      return JSON.stringify({ path: target, truncated, content: raw.slice(0, 24000) });
    }

    if (name === "write_or_edit_file") {
      const target = resolvePcPath(String(args.path ?? ""));
      if (isBlockedPcPath(target)) return JSON.stringify({ error: "Writing to system/secret path is blocked." });
      const content = String(args.content ?? "");
      const mode = String(args.mode ?? "overwrite").toLowerCase();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (mode === "append") {
        fs.appendFileSync(target, content, "utf8");
      } else {
        fs.writeFileSync(target, content, "utf8");
      }
      return JSON.stringify({ ok: true, path: target, mode, bytes: Buffer.byteLength(content, "utf8") });
    }

    if (name === "read_live_screen") {
      const psScript = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WinScreenHelper {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$hwnd = [WinScreenHelper]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][WinScreenHelper]::GetWindowText($hwnd, $sb, 512)
$pidOut = 0
[void][WinScreenHelper]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
$procName = (Get-Process -Id $pidOut -ErrorAction SilentlyContinue).ProcessName
$openWins = Get-Process | Where-Object { $_.MainWindowTitle -ne "" } | Select-Object -First 15 ProcessName, MainWindowTitle
$controls = @()
try {
  $el = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  if ($el) {
    $cond = [System.Windows.Automation.Condition]::TrueCondition
    $all = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    for ($i = 0; $i -lt [Math]::Min($all.Count, 120); $i++) {
      $c = $all[$i]
      $n = $c.Current.Name
      if ($n -and $n.Trim().Length -gt 0 -and $controls.Count -lt 35) {
        $rect = $c.Current.BoundingRectangle
        $xy = ""
        if (-not [double]::IsInfinity($rect.Width) -and $rect.Width -gt 0 -and $rect.Height -gt 0) {
          $cx = [int]($rect.Left + $rect.Width / 2)
          $cy = [int]($rect.Top + $rect.Height / 2)
          $xy = " @($cx,$cy)"
        }
        $controls += "$($c.Current.ControlType.ProgrammaticName.Replace('ControlType.','')): $($n.Trim())$xy"
      }
    }
  }
} catch {}
@{
  foreground_title = $sb.ToString()
  foreground_process = $procName
  open_windows = $openWins
  visible_controls = $controls
} | ConvertTo-Json -Depth 4 -Compress
`;
      const out = execFileSync("powershell", ["-NoProfile", "-Command", psScript], {
        encoding: "utf8",
        timeout: 9000,
      }).trim();
      return out || JSON.stringify({ error: "Empty screen snapshot" });
    }

    if (name === "chrome_control") {
      const action = String(args.action ?? "").trim();
      const value = String(args.value ?? "").trim();
      const focusChromePs = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ChromeFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@
$p = Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) {
  Start-Process "chrome.exe"
  Start-Sleep -Milliseconds 900
  $p = Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
}
if ($p) {
  if ([ChromeFocus]::IsIconic($p.MainWindowHandle)) { [void][ChromeFocus]::ShowWindow($p.MainWindowHandle, 9) }
  [void][ChromeFocus]::SetForegroundWindow($p.MainWindowHandle)
  Start-Sleep -Milliseconds 120
}
`;
      if (action === "open_url" || action === "search" || action === "youtube_search" || action === "youtube_play") {
        let url = value;
        if (action === "search") {
          url = `https://www.google.com/search?q=${encodeURIComponent(value)}`;
        } else if (action === "youtube_search") {
          url = `https://www.youtube.com/results?search_query=${encodeURIComponent(value)}`;
        } else if (action === "youtube_play") {
          const query = value || "dj hindi song";
          url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
          try {
            const ytResp = await fetch(url, {
              headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
              },
              signal: AbortSignal.timeout(5000),
            });
            if (ytResp.ok) {
              const html = await ytResp.text();
              const m = html.match(/"videoRenderer":\{"videoId":"([a-zA-Z0-9_-]{11})"/) ||
                html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
              if (m?.[1]) {
                url = `https://www.youtube.com/watch?v=${m[1]}&autoplay=1`;
              }
            }
          } catch {
            // Fall back to YouTube search results URL
          }
        } else if (url && !/^https?:\/\//i.test(url)) {
          url = url.includes(".") ? `https://${url}` : `https://www.${url.toLowerCase().replace(/\s+/g, "")}.com`;
        }
        if (!url) return JSON.stringify({ error: "Missing URL or search query" });
        execFileSync(
          "powershell",
          ["-NoProfile", "-Command", `Start-Process "chrome.exe" -ArgumentList '${url.replace(/'/g, "''")}'`],
          { encoding: "utf8", timeout: 6000 },
        );
        return JSON.stringify({ ok: true, action, url });
      }
      if (action === "focus") {
        execFileSync("powershell", ["-NoProfile", "-Command", focusChromePs], { encoding: "utf8", timeout: 6000 });
        return JSON.stringify({ ok: true, action });
      }
      const keyMap: Record<string, string> = {
        new_tab: "^t",
        close_tab: "^w",
        reopen_tab: "^+t",
        next_tab: "^{TAB}",
        prev_tab: "^+{TAB}",
        refresh: "{F5}",
        back: "%{LEFT}",
        forward: "%{RIGHT}",
        scroll_down: "{PGDN}",
        scroll_up: "{PGUP}",
        downloads: "^j",
        history: "^h",
        incognito: "^+n",
      };
      if (action === "find_in_page") {
        const b64 = Buffer.from(value, "utf8").toString("base64");
        const ps = `${focusChromePs}
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('^f')
Start-Sleep -Milliseconds 120
$txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))
[System.Windows.Forms.Clipboard]::SetText($txt)
[System.Windows.Forms.SendKeys]::SendWait('^v{ENTER}')
`;
        execFileSync("powershell", ["-NoProfile", "-STA", "-Command", ps], { encoding: "utf8", timeout: 7000 });
        return JSON.stringify({ ok: true, action, query: value });
      }
      const keys = keyMap[action];
      if (!keys) return JSON.stringify({ error: `Unknown chrome_control action: ${action}` });
      const ps = `${focusChromePs}
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${keys}')
`;
      execFileSync("powershell", ["-NoProfile", "-STA", "-Command", ps], { encoding: "utf8", timeout: 7000 });
      return JSON.stringify({ ok: true, action, keys });
    }

    if (name === "window_control") {
      const action = String(args.action ?? "focus").trim();
      const query = String(args.title_or_process ?? "").trim().replace(/'/g, "''");
      if (!query) return JSON.stringify({ error: "Missing title_or_process" });
      const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinCtrl {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -like '*${query}*' -or $_.MainWindowTitle -like '*${query}*') } | Select-Object -First 1
if (-not $p) { Write-Output '{"error":"Window not found"}'; exit 0 }
$h = $p.MainWindowHandle
switch ('${action}') {
  'focus'    { [void][WinCtrl]::ShowWindow($h, 9); [void][WinCtrl]::SetForegroundWindow($h) }
  'minimize' { [void][WinCtrl]::ShowWindow($h, 6) }
  'maximize' { [void][WinCtrl]::ShowWindow($h, 3); [void][WinCtrl]::SetForegroundWindow($h) }
  'restore'  { [void][WinCtrl]::ShowWindow($h, 9); [void][WinCtrl]::SetForegroundWindow($h) }
  'close'    { $null = $p.CloseMainWindow() }
}
@{ ok = $true; action = '${action}'; process = $p.ProcessName; title = $p.MainWindowTitle } | ConvertTo-Json -Compress
`;
      const out = execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", timeout: 6000 }).trim();
      return out || JSON.stringify({ ok: true, action });
    }

    if (name === "click_ui_element") {
      const elName = String(args.name ?? "").trim().replace(/'/g, "''");
      const winTitle = String(args.window_title ?? "").trim().replace(/'/g, "''");
      if (!elName) return JSON.stringify({ error: "Missing element name" });
      const ps = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class UiaClick {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);
}
"@
$hwnd = [UiaClick]::GetForegroundWindow()
if ('${winTitle}' -ne '') {
  $p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like '*${winTitle}*' -or $_.ProcessName -like '*${winTitle}*') } | Select-Object -First 1
  if ($p) { $hwnd = $p.MainWindowHandle; [void][UiaClick]::SetForegroundWindow($hwnd); Start-Sleep -Milliseconds 120 }
}
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$target = $null
for ($i = 0; $i -lt $all.Count; $i++) {
  $c = $all[$i]
  if ($c.Current.Name -and $c.Current.Name -like '*${elName}*') { $target = $c; break }
}
if (-not $target) { Write-Output '{"error":"UI element not found"}'; exit 0 }
$invoked = $false
try {
  $pat = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
  if ($pat) { $pat.Invoke(); $invoked = $true }
} catch {}
if (-not $invoked) {
  $r = $target.Current.BoundingRectangle
  if (-not [double]::IsInfinity($r.Width) -and $r.Width -gt 0) {
    $cx = [int]($r.Left + $r.Width / 2); $cy = [int]($r.Top + $r.Height / 2)
    [void][UiaClick]::SetCursorPos($cx, $cy)
    Start-Sleep -Milliseconds 40
    [UiaClick]::mouse_event(0x02, 0, 0, 0, 0)
    [UiaClick]::mouse_event(0x04, 0, 0, 0, 0)
    $invoked = $true
  }
}
@{ ok = $invoked; clicked = $target.Current.Name } | ConvertTo-Json -Compress
`;
      const out = execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", timeout: 8000 }).trim();
      return out || JSON.stringify({ error: "Click failed" });
    }

    if (name === "bluestacks_control") {
      const action = String(args.action ?? "open").trim();
      const gameName = String(args.game_name ?? "").trim();
      const hdPlayer = "C:\\Program Files\\BlueStacks_nxt\\HD-Player.exe";
      const hdAdb = "C:\\Program Files\\BlueStacks_nxt\\HD-Adb.exe";
      if (!fs.existsSync(hdPlayer)) {
        return JSON.stringify({ error: "BlueStacks 5 (HD-Player.exe) is not installed at C:\\Program Files\\BlueStacks_nxt\\." });
      }
      if (action === "open") {
        execFileSync("powershell", ["-NoProfile", "-Command", `Start-Process '${hdPlayer}'`], {
          encoding: "utf8",
          timeout: 7000,
        });
        return JSON.stringify({ ok: true, opened: "BlueStacks 5" });
      }

      // Helper to find an online BlueStacks ADB device (e.g. emulator-5554) and list 3rd-party packages
      const psAdb = `
$conf = "C:\\ProgramData\\BlueStacks_nxt\\bluestacks.conf"
$port = "5555"
if (Test-Path $conf) {
  $line = Select-String -Path $conf -Pattern 'status\\.adb_port="(\\d+)"' | Select-Object -First 1
  if ($line) { $port = $line.Matches[0].Groups[1].Value }
}
$p = Get-Process HD-Player -ErrorAction SilentlyContinue
if (-not $p) {
  Start-Process '${hdPlayer}'
  Start-Sleep -Seconds 5
}
if (Test-Path '${hdAdb}') {
  $devLines = & '${hdAdb}' devices 2>&1
  $onlineDev = ($devLines | Where-Object { $_ -match '^(\\S+)\\s+device$' } | ForEach-Object { $Matches[1] } | Select-Object -First 1)
  if (-not $onlineDev) {
    & '${hdAdb}' connect "127.0.0.1:$port" 2>&1 | Out-Null
    $devLines = & '${hdAdb}' devices 2>&1
    $onlineDev = ($devLines | Where-Object { $_ -match '^(\\S+)\\s+device$' } | ForEach-Object { $Matches[1] } | Select-Object -First 1)
  }
  if ($onlineDev) {
    $pkgs = & '${hdAdb}' -s $onlineDev shell pm list packages -3 2>&1
    if ($LASTEXITCODE -eq 0 -and $pkgs) {
      $list = ($pkgs -split "\`n") | ForEach-Object { $_.Replace("package:", "").Trim() } | Where-Object { $_ -ne "" }
      @{ ok = $true; device = $onlineDev; packages = $list } | ConvertTo-Json -Compress
      exit 0
    }
  }
  @{ ok = $false; error = "ADB_DISABLED_OR_BOOTING" } | ConvertTo-Json -Compress
} else {
  @{ ok = $false; error = "HD-Adb.exe not found" } | ConvertTo-Json -Compress
}
`;
      const rawOut = execFileSync("powershell", ["-NoProfile", "-Command", psAdb], {
        encoding: "utf8",
        timeout: 15000,
      }).trim();
      if (action === "list_games") {
        return rawOut || JSON.stringify({ ok: false, error: "Could not query BlueStacks games" });
      }
      if (action === "launch_game") {
        let parsed: { ok?: boolean; device?: string; packages?: string[]; error?: string } = {};
        try {
          parsed = JSON.parse(rawOut);
        } catch {
          return JSON.stringify({ ok: false, error: rawOut });
        }
        if (!parsed.ok || !parsed.packages || parsed.packages.length === 0) {
          return JSON.stringify({
            ok: false,
            bluestacks_opened: true,
            error:
              parsed.error === "ADB_DISABLED_OR_BOOTING"
                ? "BlueStacks 5 is open, but ADB is disabled or BlueStacks is still booting. Enable Settings -> Advanced -> Android debug bridge (ADB) in BlueStacks to launch games by voice."
                : "No user-installed games found in BlueStacks.",
          });
        }
        const q = gameName.toLowerCase().replace(/\s+/g, "");
        const utilityRe = /(verifier|safetycore|shizuku|apptoapk|continuousrecorder|aihub|secure\.space|epicgames\.portal|k2tap)/i;
        const gamePkgs = parsed.packages.filter((pkg) => !utilityRe.test(pkg));
        const pool = gamePkgs.length > 0 ? gamePkgs : parsed.packages;
        const matchPkg =
          !q || q === "any" || q === "anygame" || q === "game"
            ? pool[0]
            : parsed.packages.find((pkg) => pkg.toLowerCase().includes(q)) || pool[0];
        const dev = parsed.device || "emulator-5554";
        execFileSync(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            `& '${hdAdb}' -s '${dev.replace(/'/g, "''")}' shell monkey -p '${matchPkg.replace(/'/g, "''")}' -c android.intent.category.LAUNCHER 1`,
          ],
          { encoding: "utf8", timeout: 10000 },
        );
        return JSON.stringify({ ok: true, launched_package: matchPkg, device: dev });
      }
      return JSON.stringify({ error: `Unknown bluestacks_control action: ${action}` });
    }

    if (name === "open_app_or_url") {
      const raw = String(args.target ?? "").trim();
      if (!raw) return JSON.stringify({ error: "Empty target" });
      let target = raw;
      const lower = raw.toLowerCase();
      const siteAliases: Record<string, string> = {
        facebook: "https://www.facebook.com",
        fb: "https://www.facebook.com",
        youtube: "https://www.youtube.com",
        yt: "https://www.youtube.com",
        instagram: "https://www.instagram.com",
        insta: "https://www.instagram.com",
        linkedin: "https://www.linkedin.com",
        gmail: "https://mail.google.com",
        google: "https://www.google.com",
        whatsapp: "https://web.whatsapp.com",
        github: "https://github.com",
        twitter: "https://x.com",
        x: "https://x.com",
        chatgpt: "https://chatgpt.com",
        amazon: "https://www.amazon.in",
        flipkart: "https://www.flipkart.com",
        netflix: "https://www.netflix.com",
        spotify: "https://open.spotify.com",
        telegram: "https://web.telegram.org",
        reddit: "https://www.reddit.com",
        wikipedia: "https://www.wikipedia.org",
        canva: "https://www.canva.com",
        notion: "https://www.notion.so",
        drive: "https://drive.google.com",
        "google drive": "https://drive.google.com",
        maps: "https://maps.google.com",
        "google maps": "https://maps.google.com",
        settings: "ms-settings:",
      };
      const appAliases: Record<string, string> = {
        bluestacks: "C:\\Program Files\\BlueStacks_nxt\\HD-Player.exe",
        bluestack: "C:\\Program Files\\BlueStacks_nxt\\HD-Player.exe",
        vlustack: "C:\\Program Files\\BlueStacks_nxt\\HD-Player.exe",
        "blue stack": "C:\\Program Files\\BlueStacks_nxt\\HD-Player.exe",
        "blue stacks": "C:\\Program Files\\BlueStacks_nxt\\HD-Player.exe",
        "vs code": "code",
        vscode: "code",
        "visual studio code": "code",
        "file explorer": "explorer",
        "my computer": "explorer",
        calculator: "calc",
        paint: "mspaint",
        "command prompt": "cmd",
        terminal: "wt",
        "task manager": "taskmgr",
        "control panel": "control",
      };
      if (lower === "downloads" || lower === "desktop" || lower === "documents") {
        target = resolvePcPath(raw);
      } else if (appAliases[lower]) {
        target = appAliases[lower];
      } else if (siteAliases[lower]) {
        target = siteAliases[lower];
      } else {
        const fuzzyApp = fuzzyMatchKey(lower, Object.keys(appAliases));
        const fuzzySite = fuzzyMatchKey(lower, Object.keys(siteAliases));
        if (fuzzyApp) {
          target = appAliases[fuzzyApp];
        } else if (fuzzySite) {
          target = siteAliases[fuzzySite];
        } else if (!/^https?:\/\//i.test(raw) && !raw.includes(":") && !raw.includes("\\") && /\.[a-z]{2,}$/i.test(raw)) {
          target = `https://${raw}`;
        } else if (
          !raw.includes(".") &&
          !raw.includes(":") &&
          !raw.includes("\\") &&
          !/^(notepad|calc|mspaint|cmd|powershell|explorer|chrome|msedge|firefox|code|taskmgr|control|wt|winword|excel|powerpnt)$/i.test(lower)
        ) {
          // Try installed Windows Start Menu apps before assuming a .com website
          try {
            const startAppOut = execFileSync(
              "powershell",
              [
                "-NoProfile",
                "-Command",
                `$a = Get-StartApps | Where-Object { $_.Name -like '*${raw.replace(/'/g, "''")}*' } | Select-Object -First 1; if ($a) { $a.AppID }`,
              ],
              { encoding: "utf8", timeout: 5000 },
            ).trim();
            target = startAppOut ? `shell:AppsFolder\\${startAppOut}` : `https://www.${lower.replace(/\s+/g, "")}.com`;
          } catch {
            target = `https://www.${lower.replace(/\s+/g, "")}.com`;
          }
        }
      }
      const escaped = target.replace(/'/g, "''");
      const ps = `
try {
  Start-Process '${escaped}' -ErrorAction Stop
} catch {
  $app = Get-StartApps | Where-Object { $_.Name -like '*${raw.replace(/'/g, "''")}*' } | Select-Object -First 1
  if ($app) {
    Start-Process "shell:AppsFolder\\$($app.AppID)"
  } else {
    cmd /c start "" "${raw.replace(/"/g, "")}"
  }
}
`;
      execFileSync("powershell", ["-NoProfile", "-Command", ps], {
        encoding: "utf8",
        timeout: 7000,
      });
      return JSON.stringify({ ok: true, opened: target, verified: true });
    }

    if (name === "control_pc_input") {
      const action = String(args.action ?? "").trim();
      const text = String(args.text ?? "");
      const pressEnter = Boolean(args.press_enter);
      if (action === "type_text") {
        const b64 = Buffer.from(text, "utf8").toString("base64");
        const enterCmd = pressEnter ? "\nStart-Sleep -Milliseconds 60\n[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')" : "";
        const ps = `
Add-Type -AssemblyName System.Windows.Forms
$txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))
[System.Windows.Forms.Clipboard]::SetText($txt)
Start-Sleep -Milliseconds 80
[System.Windows.Forms.SendKeys]::SendWait('^v')${enterCmd}
`;
        execFileSync("powershell", ["-NoProfile", "-STA", "-Command", ps], { encoding: "utf8", timeout: 6000 });
        return JSON.stringify({ ok: true, action, typed_chars: text.length, press_enter: pressEnter });
      }
      if (action === "send_keys") {
        const ps = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${text.replace(/'/g, "''")}')
`;
        execFileSync("powershell", ["-NoProfile", "-STA", "-Command", ps], { encoding: "utf8", timeout: 6000 });
        return JSON.stringify({ ok: true, action, keys: text });
      }
      if (action === "mouse_click") {
        const x = Math.round(Number(args.x ?? 0));
        const y = Math.round(Number(args.y ?? 0));
        const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MouseHelper {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);
}
"@
[MouseHelper]::SetCursorPos(${x}, ${y})
Start-Sleep -Milliseconds 40
[MouseHelper]::mouse_event(0x02, 0, 0, 0, 0)
[MouseHelper]::mouse_event(0x04, 0, 0, 0, 0)
`;
        execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", timeout: 6000 });
        return JSON.stringify({ ok: true, action, x, y });
      }
      if (action === "scroll") {
        const delta = Math.round(Number(args.delta ?? -300));
        const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ScrollHelper {
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);
}
"@
[ScrollHelper]::mouse_event(0x0800, 0, 0, [uint32]([int32](${delta})), 0)
`;
        execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", timeout: 6000 });
        return JSON.stringify({ ok: true, action, delta });
      }
      return JSON.stringify({ error: `Unknown control_pc_input action: ${action}` });
    }

    if (name === "run_pc_command") {
      const cmd = String(args.command ?? "").trim();
      if (!cmd) return JSON.stringify({ error: "Empty command" });
      if (BLOCKED_CMD_PATTERNS.some((re) => re.test(cmd))) {
        return JSON.stringify({ error: "Destructive command blocked for safety." });
      }
      const out = execFileSync("powershell", ["-NoProfile", "-Command", cmd], {
        encoding: "utf8",
        timeout: 10000,
      });
      return JSON.stringify({ ok: true, stdout: out.slice(0, 6000) });
    }

    return JSON.stringify({ error: `Unknown tool: ${name}` });
  } catch (err) {
    return JSON.stringify({
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// Assistant chat proxy -> Groq (openai/gpt-oss-120b with qwen/qwen3.8-27b fallback + PC tools)
app.post(
  "/api/assistant/chat",
  express.json({ limit: "1mb" }),
  async (req: Request, res: Response) => {
    const cfg = getRuntimeConfig();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    const prompt = normalizeVoicePrompt(rawPrompt);

    if (!prompt) {
      res.status(400).json({
        error: "Please type a message before sending.",
        code: "empty_prompt",
      });
      return;
    }

    if (prompt.length > 8000) {
      res.status(400).json({
        error: "Message is too long (maximum 8,000 characters).",
        code: "prompt_too_long",
      });
      return;
    }

    const customAi = loadCustomAiConfig();
    const customChatReady = customAi.chat.enabled && customAi.chat.baseUrl.length > 0 && customAi.chat.model.length > 0;

    if (!cfg.groqApiKey && !customChatReady) {
      res.status(503).json({
        error:
          "Neither GROQ_API_KEY nor a Custom Chat AI provider is configured. Add GROQ_API_KEY or enable a Custom AI provider.",
        code: "missing_api_key",
      });
      return;
    }

    const history = sanitizeHistory(body.history);
    const systemPrompt =
      typeof body.systemPrompt === "string" && body.systemPrompt.trim()
        ? body.systemPrompt.trim().slice(0, 2000)
        : "You are SpeakoFlow, a general-purpose Windows PC, Chrome, and Android (BlueStacks) AI agent. Follow Plan -> Execute -> Verify -> Self-Heal: (1) Break multi-step requests into clear steps. (2) Execute using tools (chrome_control with youtube_play for songs/videos, bluestacks_control for BlueStacks/Android games, open_app_or_url for any app/site with fuzzy Start Menu resolution, window_control, click_ui_element, control_pc_input, read_live_screen, list_directory, read_file_text, write_or_edit_file, or run_pc_command PowerShell fallback for any other OS task). (3) Verify results (check window/screen with read_live_screen if needed) and if a step fails, self-heal automatically using an alternate strategy (UIA -> coordinate mouse_click -> keyboard shortcut -> PowerShell) without asking the user. Reply concisely in the user's language (English, Hindi, or Gujarati).";

    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: systemPrompt },
      ...history,
      { role: "user", content: prompt },
    ];

    let lastError = "Chat request failed.";
    let lastStatus = 502;
    const toolsUsed: string[] = [];

    type ChatCandidate = {
      label: string;
      endpoint: string;
      apiKey: string;
      model: string;
      isFallback: boolean;
    };
    const candidates: ChatCandidate[] = [];
    if (customChatReady) {
      candidates.push({
        label: "Custom AI",
        endpoint: `${normalizeV1Base(customAi.chat.baseUrl)}/chat/completions`,
        apiKey: customAi.chat.apiKey,
        model: customAi.chat.model,
        isFallback: false,
      });
    }
    if (cfg.groqApiKey) {
      for (let gi = 0; gi < GROQ_CHAT_MODELS.length; gi += 1) {
        candidates.push({
          label: "Groq",
          endpoint: "https://api.groq.com/openai/v1/chat/completions",
          apiKey: cfg.groqApiKey,
          model: GROQ_CHAT_MODELS[gi],
          isFallback: customChatReady || gi > 0,
        });
      }
    }

    for (const cand of candidates) {
      const model = cand.model;
      const workingMessages = [...messages];
      try {
        let finalReply = "";
        let finalModel = model;

        for (let round = 0; round < 8; round += 1) {
          const headers: Record<string, string> = {
            "Content-Type": "application/json",
          };
          if (cand.apiKey) {
            headers.Authorization = `Bearer ${cand.apiKey}`;
          }
          const upstream = await fetch(cand.endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify({
              model,
              messages: workingMessages,
              tools: PC_ASSISTANT_TOOLS,
              tool_choice: "auto",
              temperature: 0.3,
              max_tokens: 1024,
            }),
            signal: AbortSignal.timeout(30000),
          });

          if (!upstream.ok) {
            lastStatus = upstream.status === 401 ? 401 : 502;
            let detail = `HTTP ${upstream.status}`;
            try {
              const errJson = (await upstream.json()) as {
                error?: { message?: string };
              };
              if (errJson?.error?.message) {
                detail = errJson.error.message;
              }
            } catch {
              // Keep HTTP status detail.
            }
            lastError = `Groq (${model}) failed: ${detail}`;
            break;
          }

          const data = (await upstream.json()) as {
            choices?: Array<{
              message?: {
                role?: string;
                content?: string | null;
                tool_calls?: Array<{
                  id: string;
                  type?: string;
                  function?: { name: string; arguments?: string };
                }>;
              };
            }>;
            model?: string;
          };
          finalModel = data.model ?? model;
          const msg = data.choices?.[0]?.message;
          const toolCalls = msg?.tool_calls ?? [];

          if (toolCalls.length > 0) {
            workingMessages.push({
              role: "assistant",
              content: msg?.content ?? "",
              tool_calls: toolCalls,
            });
            for (const tc of toolCalls) {
              const fnName = tc.function?.name ?? "";
              let fnArgs: Record<string, unknown> = {};
              try {
                fnArgs = JSON.parse(tc.function?.arguments || "{}") as Record<string, unknown>;
              } catch {
                fnArgs = {};
              }
              toolsUsed.push(fnName);
              const result = await executePcTool(fnName, fnArgs);
              workingMessages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: result,
              });
            }
            continue;
          }

          finalReply = (msg?.content ?? "").trim();
          break;
        }

        if (!finalReply) {
          if (lastStatus === 401 && candidates.length === 1) break;
          continue;
        }

        res.json({
          reply: finalReply,
          model: finalModel,
          fallbackUsed: cand.isFallback,
          toolsUsed,
        });
        return;
      } catch (err) {
        lastError =
          err instanceof Error
            ? `${cand.label} (${model}) error: ${err.message}`
            : `${cand.label} (${model}) request failed.`;
      }
    }

    if (lastStatus !== 401) {
      try {
        const localRes = await tryLocalPcIntentFallback(prompt);
        if (localRes) {
          res.json({
            reply: localRes.reply,
            model: "local-intent-fallback",
            fallbackUsed: true,
            toolsUsed: localRes.toolsUsed,
          });
          return;
        }
      } catch {
        // Fall through to returning lastError
      }
    }

    res.status(lastStatus).json({
      error: lastError,
      code: "groq_error",
    });
  },
);

// Voice transcription proxy -> Groq Whisper (default: whisper-large-v3-turbo)
app.post(
  "/api/assistant/transcribe",
  express.raw({
    type: ["audio/*", "application/octet-stream"],
    limit: "25mb",
  }),
  async (req: Request, res: Response) => {
    const cfg = getRuntimeConfig();
    const customAi = loadCustomAiConfig();
    const useCustomStt = customAi.stt.enabled && customAi.stt.baseUrl.length > 0;

    if (!cfg.groqApiKey && !useCustomStt) {
      res.status(503).json({
        error:
          "Neither GROQ_API_KEY nor a Custom STT AI provider is configured.",
        code: "missing_api_key",
      });
      return;
    }

    const audioBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (audioBuffer.length === 0) {
      res.status(400).json({
        error: "No audio data received. Please try speaking again.",
        code: "empty_audio",
      });
      return;
    }

    const rawMime =
      (typeof req.query.mime === "string" ? req.query.mime : "") ||
      (typeof req.headers["content-type"] === "string"
        ? req.headers["content-type"]
        : "") ||
      "audio/webm";
    const baseMime = rawMime.toLowerCase().split(";")[0]?.trim() || "audio/webm";
    const safeMime = ALLOWED_AUDIO_MIMES.has(baseMime)
      ? baseMime
      : "audio/webm";
    const ext = extensionForMime(safeMime);

    const sttEndpoint = useCustomStt
      ? `${normalizeV1Base(customAi.stt.baseUrl)}/audio/transcriptions`
      : "https://api.groq.com/openai/v1/audio/transcriptions";
    const sttModels = useCustomStt
      ? [customAi.stt.model || "whisper-1"]
      : Array.from(new Set([cfg.whisperModel, "whisper-large-v3"]));
    const sttApiKey = useCustomStt ? customAi.stt.apiKey : cfg.groqApiKey;

    let lastSttError = "Transcription request failed.";
    let lastSttStatus = 502;
    for (const sttModel of sttModels) {
      const form = new FormData();
      const audioBlob = new Blob([audioBuffer], { type: safeMime });
      form.append("file", audioBlob, `recording.${ext}`);
      form.append("model", sttModel);
      if (
        typeof req.query.language === "string" &&
        /^[a-z]{2,3}$/i.test(req.query.language.trim())
      ) {
        form.append("language", req.query.language.trim().toLowerCase());
      }

      try {
        const headers: Record<string, string> = {};
        if (sttApiKey) headers.Authorization = `Bearer ${sttApiKey}`;
        const upstream = await fetch(sttEndpoint, {
          method: "POST",
          headers,
          body: form,
          signal: AbortSignal.timeout(30000),
        });

        if (!upstream.ok) {
          lastSttStatus = upstream.status === 401 ? 401 : 502;
          let detail = `HTTP ${upstream.status}`;
          try {
            const errJson = (await upstream.json()) as {
              error?: { message?: string };
            };
            if (errJson?.error?.message) {
              detail = errJson.error.message;
            }
          } catch {
            // Keep HTTP status detail.
          }
          lastSttError = `${useCustomStt ? "Custom STT" : "Groq Whisper"} (${sttModel}) failed: ${detail}`;
          if (upstream.status === 401) break;
          continue;
        }

        const data = (await upstream.json()) as { text?: string };
        res.json({
          text: (data.text ?? "").trim(),
          model: sttModel,
        });
        return;
      } catch (err) {
        lastSttError =
          err instanceof Error
            ? `Transcription error: ${err.message}`
            : "Transcription request failed.";
      }
    }

    res.status(lastSttStatus).json({
      error: lastSttError,
      code: "whisper_error",
    });
  },
);

// TTS proxy -> Local Kokoro-FastAPI if reachable; otherwise returns JSON fallback directive
// (HTTP 200 JSON so browser dev tools do not log noisy failed network requests).
app.post(
  "/api/tts/speak",
  express.json({ limit: "256kb" }),
  async (req: Request, res: Response) => {
    const cfg = getRuntimeConfig();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const requestedVoice =
      typeof body.voice === "string" ? body.voice.trim() : "";
    const voice = VOICE_NAME_PATTERN.test(requestedVoice)
      ? requestedVoice
      : cfg.kokoroVoice;

    if (!text) {
      res.status(400).json({ error: "No text provided for speech synthesis." });
      return;
    }

    const customAi = loadCustomAiConfig();
    const useCustomTts = customAi.tts.enabled && customAi.tts.baseUrl.length > 0;
    const voiceProfile = computeWhisperProfile(loadVoicePrefs());
    const endpoint = useCustomTts
      ? `${normalizeV1Base(customAi.tts.baseUrl)}/audio/speech`
      : `${normalizeV1Base(cfg.kokoroBaseUrl)}/audio/speech`;
    const ttsModel = useCustomTts ? customAi.tts.model || "tts-1" : "kokoro";
    const ttsVoice = useCustomTts && customAi.tts.voice ? customAi.tts.voice : voice;
    const ttsHeaders: Record<string, string> = { "Content-Type": "application/json" };
    if (useCustomTts && customAi.tts.apiKey) {
      ttsHeaders.Authorization = `Bearer ${customAi.tts.apiKey}`;
    }
    try {
      const upstream = await fetch(endpoint, {
        method: "POST",
        headers: ttsHeaders,
        body: JSON.stringify({
          model: ttsModel,
          input: text.slice(0, 2000),
          voice: ttsVoice,
          speed: voiceProfile.kokoroSpeed,
          response_format: "mp3",
        }),
        signal: AbortSignal.timeout(useCustomTts ? 10000 : 2500),
      });

      if (!upstream.ok) {
        res.json({
          fallback: true,
          voice,
          whisperActive: voiceProfile.whisperActive,
          volume: voiceProfile.volume,
          rate: voiceProfile.rate,
          reason: `Kokoro server returned HTTP ${upstream.status}.`,
        });
        return;
      }

      const contentType = upstream.headers.get("content-type") || "audio/mpeg";
      const audioBytes = Buffer.from(await upstream.arrayBuffer());
      if (audioBytes.length === 0) {
        res.json({
          fallback: true,
          voice,
          whisperActive: voiceProfile.whisperActive,
          volume: voiceProfile.volume,
          rate: voiceProfile.rate,
          reason: "Kokoro returned empty audio.",
        });
        return;
      }

      res.setHeader("Content-Type", contentType);
      res.setHeader("X-TTS-Engine", "kokoro");
      res.setHeader("X-TTS-Voice", voice);
      res.setHeader("X-Whisper-Active", String(voiceProfile.whisperActive));
      res.setHeader("X-TTS-Volume", String(voiceProfile.volume));
      res.setHeader("X-TTS-Rate", String(voiceProfile.rate));
      res.send(audioBytes);
    } catch {
      res.json({
        fallback: true,
        voice,
        whisperActive: voiceProfile.whisperActive,
        volume: voiceProfile.volume,
        rate: voiceProfile.rate,
        reason:
          "Local Kokoro server is not running — falling back to browser speechSynthesis.",
      });
    }
  },
);

// ---------------------------------------------------------------------------
// PC Robot v0.2.0 API (shared workspace logs/skills.json, actions.jsonl,
// memory.json, watchers.json, Instant Router, Browser DOM & Takeover Halo)
// ---------------------------------------------------------------------------

const LOGS_DIR = path.resolve(__dirname, "logs");
const SKILLS_FILE = path.join(LOGS_DIR, "skills.json");
const ACTIONS_FILE = path.join(LOGS_DIR, "actions.jsonl");
const MEMORY_FILE = path.join(LOGS_DIR, "memory.json");
const WATCHERS_FILE = path.join(LOGS_DIR, "watchers.json");
const VOICE_PREFS_FILE = path.join(LOGS_DIR, "voice_prefs.json");

const ALLOWED_SKILL_KINDS = new Set([
  "cli_command",
  "uia_click",
  "shortcut",
  "unicode_paste",
]);

interface RobotSkill {
  slug: string;
  name: string;
  description: string;
  trigger_phrases: string[];
  actions: Array<Record<string, unknown>>;
  created_at_utc: string;
  run_count: number;
}

interface RobotMemory {
  id: string;
  kind: string;
  content: string;
  tags: string;
  updated_at_utc: string;
}

interface RobotWatcher {
  id: string;
  kind: string;
  target: string;
  pattern: string;
  message: string;
  enabled: boolean;
  triggered_count: number;
  created_at_utc: string;
}

function slugifyName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}

function readJsonArray<T>(filePath: string): T[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function appendAudit(
  level: string,
  target: string,
  success: boolean,
  detail: string,
): void {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    const row = JSON.stringify({
      timestamp_utc: new Date().toISOString(),
      level,
      target,
      success,
      detail,
      duration_ms: 4,
    });
    fs.appendFileSync(ACTIONS_FILE, `${row}\n`, "utf8");
  } catch {
    // Non-fatal in read-only environments
  }
}

const takeoverState = {
  state: "IDLE" as "IDLE" | "COUNTDOWN" | "AI_ACTIVE" | "USER_CONTROL",
  halo_visible: false,
  countdown_end_ms: 0,
  current_action: null as string | null,
  last_reason: "Ready",
  override_count: 0,
};

function getTakeoverSnapshot() {
  const now = Date.now();
  if (
    takeoverState.state === "COUNTDOWN" &&
    now >= takeoverState.countdown_end_ms
  ) {
    takeoverState.state = "AI_ACTIVE";
    takeoverState.last_reason = "Countdown finished; AI control active";
  }
  return {
    state: takeoverState.state,
    halo_visible: takeoverState.halo_visible,
    countdown_remaining_ms:
      takeoverState.state === "COUNTDOWN"
        ? Math.max(0, takeoverState.countdown_end_ms - now)
        : 0,
    current_action: takeoverState.current_action,
    last_reason: takeoverState.last_reason,
    override_count: takeoverState.override_count,
  };
}

function compileSkillCandidatesFromAudit(minRepeats = 2) {
  const rows = (() => {
    try {
      if (!fs.existsSync(ACTIONS_FILE)) return [];
      return fs
        .readFileSync(ACTIONS_FILE, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(
          (r): r is Record<string, unknown> =>
            !!r &&
            r.success === true &&
            ["L0", "L1", "L2", "L3"].includes(String(r.level ?? "")),
        );
    } catch {
      return [];
    }
  })();

  const toAction = (entry: Record<string, unknown>) => {
    const level = String(entry.level ?? "");
    const target = String(entry.target ?? "");
    if (level === "L0")
      return { kind: "cli_command", command: target, explicit_approval: false };
    if (level === "L1") {
      const [win, elem] = target.split("::");
      return {
        kind: "uia_click",
        element_name: elem || target,
        window_title: win === "*" ? null : win,
      };
    }
    if (level === "L2")
      return { kind: "shortcut", keys: target.split("+").filter(Boolean) };
    return {
      kind: "unicode_paste",
      text: target.replace(/^paste\(/, "").replace(/\)$/, ""),
    };
  };

  const counts = new Map<
    string,
    { count: number; actions: Array<Record<string, unknown>> }
  >();
  for (const winLen of [2, 3]) {
    for (let i = 0; i <= rows.length - winLen; i += 1) {
      const slice = rows.slice(i, i + winLen);
      const sig = slice.map((e) => `${e.level}:${e.target}`).join(" -> ");
      const existing = counts.get(sig);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(sig, { count: 1, actions: slice.map(toAction) });
      }
    }
  }

  return Array.from(counts.entries())
    .filter(([, v]) => v.count >= minRepeats)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5)
    .map(([signature, v], idx) => ({
      suggested_name: `Routine ${idx + 1}`,
      signature,
      occurrences: v.count,
      actions: v.actions,
    }));
}

const INSTANT_APPS: Record<string, { command: string; reply: string }> = {
  chrome: { command: "start chrome", reply: "Opening Google Chrome." },
  edge: { command: "start msedge", reply: "Opening Microsoft Edge." },
  notepad: { command: "start notepad", reply: "Opening Notepad." },
  calculator: { command: "start calc", reply: "Opening Calculator." },
  calc: { command: "start calc", reply: "Opening Calculator." },
  explorer: { command: "start explorer", reply: "Opening File Explorer." },
  terminal: { command: "start wt", reply: "Opening Windows Terminal." },
  vscode: { command: "start code", reply: "Opening VS Code." },
  "vs code": { command: "start code", reply: "Opening VS Code." },
};

const INSTANT_SHORTCUTS: Array<{
  re: RegExp;
  keys: string[];
  reply: string;
}> = [
  {
    re: /^(?:volume\s+up|louder|awaz\s+badhao|અવાજ\s+વધારો)$/i,
    keys: ["VOLUME_UP"],
    reply: "Volume turned up.",
  },
  {
    re: /^(?:volume\s+down|quieter|awaz\s+kam\s+karo|અવાજ\s+ઓછો\s+કરો)$/i,
    keys: ["VOLUME_DOWN"],
    reply: "Volume turned down.",
  },
  {
    re: /^(?:mute|unmute|awaz\s+band\s+karo)$/i,
    keys: ["VOLUME_MUTE"],
    reply: "Audio mute toggled.",
  },
  {
    re: /^(?:pause|play|pause\s+music|play\s+music)$/i,
    keys: ["MEDIA_PLAY_PAUSE"],
    reply: "Toggled play/pause.",
  },
  {
    re: /^(?:new\s+tab|open\s+new\s+tab)$/i,
    keys: ["CTRL", "T"],
    reply: "Opened a new tab.",
  },
  {
    re: /^(?:close\s+tab|close\s+this\s+tab)$/i,
    keys: ["CTRL", "W"],
    reply: "Closed the current tab.",
  },
  {
    re: /^(?:take\s+(?:a\s+)?screenshot|screenshot)$/i,
    keys: ["WIN", "SHIFT", "S"],
    reply: "Opened screenshot tool.",
  },
  {
    re: /^(?:show\s+desktop|minimize\s+all)$/i,
    keys: ["WIN", "D"],
    reply: "Showing desktop.",
  },
];

function extractDomFromHtml(html: string, title = "", url = "") {
  const elements: Array<{
    index: number;
    role: string;
    text: string;
    bounding_rect: [number, number, number, number];
    is_enabled: boolean;
  }> = [];

  const pushEl = (role: string, rawText: string) => {
    const clean = rawText
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    if (!clean || elements.length >= 60) return;
    elements.push({
      index: elements.length + 1,
      role,
      text: clean,
      bounding_rect: [0, 0, 100, 32],
      is_enabled: true,
    });
  };

  for (const m of html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    pushEl("link", m[1] ?? "");
  }
  for (const m of html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)) {
    pushEl("button", m[1] ?? "");
  }
  for (const m of html.matchAll(/<input\b([^>]*)\/?>/gi)) {
    const attrs = m[1] ?? "";
    const placeholder =
      attrs.match(/(?:placeholder|aria-label|name)=["']([^"']+)["']/i)?.[1] ??
      attrs.match(/type=["']([^"']+)["']/i)?.[1] ??
      "input";
    pushEl("input", placeholder);
  }
  for (const m of html.matchAll(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi)) {
    pushEl("heading", m[1] ?? "");
  }

  const hay = `${title} ${url} ${elements.map((e) => e.text).join(" ")}`.toLowerCase();
  const isCaptcha = [
    "captcha",
    "recaptcha",
    "hcaptcha",
    "turnstile",
    "verify you are human",
    "i'm not a robot",
  ].some((t) => hay.includes(t));
  const isOtp = [
    "one-time password",
    "verification code",
    "enter otp",
    "two-factor",
  ].some((t) => hay.includes(t));
  const isLogin = ["/login", "/signin", "sign in to", "enter your password"].some(
    (t) => hay.includes(t),
  );

  const handoff = isCaptcha
    ? {
        needed: true,
        reason: "captcha",
        message:
          "Hey, please solve this CAPTCHA. I will pause and resume automatically once cleared.",
      }
    : isOtp
      ? {
          needed: true,
          reason: "otp",
          message:
            "Please enter your OTP or 2FA code — I'm paused and will resume after.",
        }
      : isLogin
        ? {
            needed: true,
            reason: "login",
            message:
              "This page needs your login. Please sign in and I'll take over again.",
          }
        : { needed: false, reason: "none", message: "" };

  return {
    is_browser: true,
    browser_name: "Chrome",
    window_title: title || "Active Browser Tab",
    page_url: url || null,
    elements,
    handoff,
  };
}

app.get("/api/robot/takeover", (_req: Request, res: Response) => {
  res.json(getTakeoverSnapshot());
});

app.post(
  "/api/robot/takeover",
  express.json({ limit: "64kb" }),
  (req: Request, res: Response) => {
    const mode = String(req.body?.mode ?? "status");
    if (mode === "countdown") {
      const secs = Math.min(10, Math.max(1, Number(req.body?.countdown_secs) || 3));
      const label = String(req.body?.action ?? "AI L1-L4 action").slice(0, 80);
      takeoverState.state = "COUNTDOWN";
      takeoverState.halo_visible = true;
      takeoverState.countdown_end_ms = Date.now() + secs * 1000;
      takeoverState.current_action = label;
      takeoverState.last_reason = `AI requesting control (${secs}s countdown)`;
    } else if (mode === "override") {
      const reason = String(req.body?.reason ?? "Physical user input").slice(0, 100);
      takeoverState.state = "USER_CONTROL";
      takeoverState.halo_visible = false;
      takeoverState.current_action = null;
      takeoverState.override_count += 1;
      takeoverState.last_reason = `USER_CONTROL: ${reason}`;
      appendAudit("GUARD", "USER_CONTROL", false, reason);
    } else if (mode === "reset") {
      takeoverState.state = "IDLE";
      takeoverState.halo_visible = false;
      takeoverState.current_action = null;
      takeoverState.countdown_end_ms = 0;
      takeoverState.last_reason = "Reset to ready";
    }
    res.json(getTakeoverSnapshot());
  },
);

app.post(
  "/api/robot/dom",
  express.json({ limit: "256kb" }),
  (req: Request, res: Response) => {
    const preset = String(req.body?.preset ?? "");
    if (preset === "captcha") {
      res.json(
        extractDomFromHtml(
          `<h1>Security Check</h1><p>Please verify you are human</p><button>I'm not a robot (reCAPTCHA)</button><button>Continue</button>`,
          "Security Check - Google Chrome",
          "https://example.com/challenge",
        ),
      );
      return;
    }
    const rawHtml =
      typeof req.body?.html === "string" && req.body.html.trim().length > 0
        ? req.body.html.slice(0, 120000)
        : `<h1>Workspace Dashboard</h1><a href="/docs">Documentation</a><a href="/settings">Settings</a><input placeholder="Search files..." /><button>New Report</button><button>Export CSV</button>`;
    const title =
      typeof req.body?.title === "string"
        ? req.body.title.slice(0, 160)
        : "Workspace Dashboard - Google Chrome";
    const url =
      typeof req.body?.url === "string"
        ? req.body.url.slice(0, 260)
        : "https://localhost:3000/";
    res.json(extractDomFromHtml(rawHtml, title, url));
  },
);

app.get("/api/robot/skills", (_req: Request, res: Response) => {
  res.json({ skills: readJsonArray<RobotSkill>(SKILLS_FILE) });
});

app.get("/api/robot/skills/candidates", (_req: Request, res: Response) => {
  res.json({ candidates: compileSkillCandidatesFromAudit(2) });
});

app.post(
  "/api/robot/skills",
  express.json({ limit: "256kb" }),
  (req: Request, res: Response) => {
    const name = String(req.body?.name ?? "").trim();
    const slug = slugifyName(name);
    if (!slug) {
      res.status(400).json({ error: "Skill name must contain letters or numbers." });
      return;
    }
    const actionsRaw = Array.isArray(req.body?.actions) ? req.body.actions : [];
    const actions = actionsRaw
      .filter(
        (a): a is Record<string, unknown> =>
          !!a && typeof a === "object" && ALLOWED_SKILL_KINDS.has(String((a as Record<string, unknown>).kind ?? "")),
      )
      .slice(0, 25);
    if (actions.length === 0) {
      res.status(400).json({ error: "Skill requires at least one L0-L3 action." });
      return;
    }
    const triggers = Array.isArray(req.body?.trigger_phrases)
      ? req.body.trigger_phrases
          .map((t: unknown) => String(t).trim().toLowerCase())
          .filter(Boolean)
          .slice(0, 8)
      : [name.toLowerCase()];

    const skill: RobotSkill = {
      slug,
      name,
      description:
        String(req.body?.description ?? "").trim() ||
        `Runs saved ${actions.length}-step PC workflow '${name}'.`,
      trigger_phrases: triggers.length > 0 ? triggers : [name.toLowerCase()],
      actions,
      created_at_utc: new Date().toISOString(),
      run_count: 0,
    };

    const skills = readJsonArray<RobotSkill>(SKILLS_FILE);
    const existingIdx = skills.findIndex((s) => s.slug === slug);
    if (existingIdx >= 0) {
      skill.run_count = skills[existingIdx]!.run_count;
      skills[existingIdx] = skill;
    } else {
      skills.push(skill);
    }
    writeJsonAtomic(SKILLS_FILE, skills);
    res.status(201).json({ status: "ok", skill });
  },
);

app.post(
  "/api/robot/skills/run",
  express.json({ limit: "64kb" }),
  (req: Request, res: Response) => {
    const query = String(req.body?.slug ?? req.body?.name ?? "").trim();
    const targetSlug = slugifyName(query);
    const skills = readJsonArray<RobotSkill>(SKILLS_FILE);
    const skill = skills.find(
      (s) =>
        s.slug === targetSlug ||
        s.name.toLowerCase() === query.toLowerCase() ||
        s.trigger_phrases.includes(query.toLowerCase()),
    );
    if (!skill) {
      res.status(404).json({ error: `Skill not found: ${query}` });
      return;
    }
    if (takeoverState.state === "USER_CONTROL") {
      res.status(423).json({ status: "USER_CONTROL", user_override: true });
      return;
    }
    skill.run_count += 1;
    writeJsonAtomic(SKILLS_FILE, skills);
    for (const act of skill.actions) {
      const kind = String(act.kind ?? "");
      const lvl =
        kind === "cli_command"
          ? "L0"
          : kind === "uia_click"
            ? "L1"
            : kind === "shortcut"
              ? "L2"
              : "L3";
      const tgt =
        kind === "cli_command"
          ? String(act.command ?? "")
          : kind === "uia_click"
            ? `${act.window_title ?? "*"}::${act.element_name ?? ""}`
            : kind === "shortcut"
              ? (Array.isArray(act.keys) ? act.keys.join("+") : "")
              : `paste(${String(act.text ?? "").slice(0, 32)})`;
      appendAudit(lvl, tgt, true, `Skill '${skill.name}'`);
    }
    res.json({
      status: "ok",
      skill,
      steps_executed: skill.actions.length,
    });
  },
);

app.post(
  "/api/robot/skills/delete",
  express.json({ limit: "32kb" }),
  (req: Request, res: Response) => {
    const targetSlug = slugifyName(String(req.body?.slug ?? req.body?.name ?? ""));
    const skills = readJsonArray<RobotSkill>(SKILLS_FILE);
    const kept = skills.filter((s) => s.slug !== targetSlug);
    writeJsonAtomic(SKILLS_FILE, kept);
    res.json({ status: "ok", deleted: kept.length !== skills.length });
  },
);

app.post(
  "/api/robot/router",
  express.json({ limit: "32kb" }),
  (req: Request, res: Response) => {
    const t0 = performance.now();
    const raw = String(req.body?.text ?? "").trim();
    const cleaned = raw.replace(/[.!?,]+$/g, "");
    const lower = cleaned.toLowerCase();
    const stripped = lower.replace(
      /^(?:run|start|execute|activate|trigger|launch|do(?:\s+my)?)\s+/,
      "",
    );

    // 1. Saved voice skill match
    const skills = readJsonArray<RobotSkill>(SKILLS_FILE);
    const skillHit = skills.find(
      (s) =>
        s.name.toLowerCase() === lower ||
        s.name.toLowerCase() === stripped ||
        s.slug.replace(/_/g, " ") === stripped ||
        s.trigger_phrases.includes(lower) ||
        s.trigger_phrases.includes(stripped),
    );
    if (skillHit) {
      res.json({
        matched: true,
        route: "instant_skill",
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        reply: `Running skill '${skillHit.name}' (${skillHit.actions.length} steps).`,
        skill: skillHit,
      });
      return;
    }

    // 2. Shortcuts (unless multi-step)
    const complex = /\b(?:and\s+then|then|after\s+that|also|search\s+for|write|email|summarize)\b/i.test(cleaned);
    if (!complex) {
      for (const rule of INSTANT_SHORTCUTS) {
        if (rule.re.test(cleaned)) {
          res.json({
            matched: true,
            route: "instant_shortcut",
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            keys: rule.keys,
            reply: rule.reply,
          });
          return;
        }
      }

      const appMatch =
        cleaned.match(/^(?:open|launch|start|kholo)\s+(?:the\s+)?([a-zA-Z0-9 ]{2,20})$/i) ??
        cleaned.match(/^([a-zA-Z0-9 ]{2,20})\s+(?:kholo|khol)$/i);
      const appKey = appMatch?.[1]?.trim().toLowerCase() ?? "";
      if (appKey && INSTANT_APPS[appKey]) {
        const hit = INSTANT_APPS[appKey]!;
        res.json({
          matched: true,
          route: "instant_app",
          latencyMs: Number((performance.now() - t0).toFixed(2)),
          command: hit.command,
          reply: hit.reply,
        });
        return;
      }
    }

    res.json({
      matched: false,
      route: "groq",
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      reply: `Complex command routed to ${GROQ_CHAT_MODELS[0]}.`,
    });
  },
);

app.get("/api/robot/memory", (req: Request, res: Response) => {
  const q = String(req.query.q ?? "").trim().toLowerCase();
  const items = readJsonArray<RobotMemory>(MEMORY_FILE);
  const filtered = q
    ? items.filter(
        (m) =>
          m.content.toLowerCase().includes(q) ||
          m.tags.toLowerCase().includes(q),
      )
    : items;
  res.json({ memories: filtered });
});

app.post(
  "/api/robot/memory",
  express.json({ limit: "64kb" }),
  (req: Request, res: Response) => {
    const content = String(req.body?.content ?? "").trim().slice(0, 600);
    if (!content) {
      res.status(400).json({ error: "Memory content cannot be empty." });
      return;
    }
    const items = readJsonArray<RobotMemory>(MEMORY_FILE);
    const entry: RobotMemory = {
      id: `mem_${Date.now().toString(36)}`,
      kind: String(req.body?.kind ?? "fact").slice(0, 24),
      content,
      tags: String(req.body?.tags ?? "").slice(0, 80),
      updated_at_utc: new Date().toISOString(),
    };
    const dedup = items.filter(
      (m) => m.content.toLowerCase() !== content.toLowerCase(),
    );
    dedup.unshift(entry);
    writeJsonAtomic(MEMORY_FILE, dedup.slice(0, 200));
    res.status(201).json({ status: "ok", memory: entry });
  },
);

app.post(
  "/api/robot/memory/delete",
  express.json({ limit: "16kb" }),
  (req: Request, res: Response) => {
    const id = String(req.body?.id ?? "");
    const items = readJsonArray<RobotMemory>(MEMORY_FILE);
    const kept = items.filter((m) => m.id !== id);
    writeJsonAtomic(MEMORY_FILE, kept);
    res.json({ status: "ok", deleted: kept.length !== items.length });
  },
);

app.get("/api/robot/watchers", (_req: Request, res: Response) => {
  res.json({ watchers: readJsonArray<RobotWatcher>(WATCHERS_FILE) });
});

app.post(
  "/api/robot/watchers",
  express.json({ limit: "32kb" }),
  (req: Request, res: Response) => {
    const allowed = new Set(["file_change", "build_log", "downloads_dir"]);
    const kind = String(req.body?.kind ?? "build_log");
    const target = String(req.body?.target ?? "").trim().slice(0, 260);
    if (!allowed.has(kind) || !target) {
      res.status(400).json({ error: "Valid watcher kind and target path are required." });
      return;
    }
    const items = readJsonArray<RobotWatcher>(WATCHERS_FILE);
    const watcher: RobotWatcher = {
      id: `w_${Date.now().toString(36)}`,
      kind,
      target,
      pattern: String(req.body?.pattern ?? "build succeeded|failed|error").slice(0, 120),
      message:
        String(req.body?.message ?? "").trim().slice(0, 160) ||
        `Alert when ${path.basename(target)} updates`,
      enabled: true,
      triggered_count: 0,
      created_at_utc: new Date().toISOString(),
    };
    items.unshift(watcher);
    writeJsonAtomic(WATCHERS_FILE, items.slice(0, 50));
    res.status(201).json({ status: "ok", watcher });
  },
);

app.post(
  "/api/robot/watchers/delete",
  express.json({ limit: "16kb" }),
  (req: Request, res: Response) => {
    const id = String(req.body?.id ?? "");
    const items = readJsonArray<RobotWatcher>(WATCHERS_FILE);
    const kept = items.filter((w) => w.id !== id);
    writeJsonAtomic(WATCHERS_FILE, kept);
    res.json({ status: "ok", deleted: kept.length !== items.length });
  },
);

async function startServer() {
  const desktopRoot = path.resolve(__dirname, "desktop-app");
  const distDir = path.resolve(desktopRoot, "dist");
  const isProd =
    process.env.NODE_ENV === "production" ||
    process.argv.includes("--production");

  if (!isProd) {
    const desktopRequire = createRequire(
      path.resolve(desktopRoot, "package.json"),
    );
    const viteEntry = desktopRequire.resolve("vite");
    const { createServer: createViteServer } = await import(
      pathToFileURL(viteEntry).href
    );
    const vite = await createViteServer({
      root: desktopRoot,
      configFile: path.resolve(desktopRoot, "vite.config.ts"),
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.use((req: Request, res: Response, next) => {
      if (req.path.startsWith("/api/")) {
        next();
        return;
      }
      if (req.path === "/hud.html") {
        res.sendFile(path.join(distDir, "hud.html"));
        return;
      }
      if (req.path === "/avatar.html") {
        res.sendFile(path.join(distDir, "avatar.html"));
        return;
      }
      res.sendFile(path.join(distDir, "index.html"));
    });
  } else {
    app.get("/", (_req: Request, res: Response) => {
      res
        .status(503)
        .send("Frontend build missing. Run `npm run build` first.");
    });
  }

  app.listen(PORT, HOST, () => {
    const cfg = getRuntimeConfig();
    console.log(
      `[SpeakoFlow] Server listening on http://${HOST}:${PORT} (mode=${isProd ? "prod" : "dev"}, groq=${cfg.groqApiKey ? "configured" : "not-set"}, whisper=${cfg.whisperModel}, kokoroVoice=${cfg.kokoroVoice})`,
    );
  });
}

void startServer();
