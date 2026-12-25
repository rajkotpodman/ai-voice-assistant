import express from "express";
import type { Request, Response } from "express";
import fs from "node:fs";
import { createRequire } from "node:module";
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
  "llama-3.3-70b-versatile",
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

// Assistant chat proxy -> Groq (openai/gpt-oss-120b with llama-3.3-70b-versatile fallback)
app.post(
  "/api/assistant/chat",
  express.json({ limit: "1mb" }),
  async (req: Request, res: Response) => {
    const cfg = getRuntimeConfig();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";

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

    if (!cfg.groqApiKey) {
      res.status(503).json({
        error:
          "GROQ_API_KEY is not configured in server secrets. Add GROQ_API_KEY to enable online Groq replies.",
        code: "missing_api_key",
      });
      return;
    }

    const history = sanitizeHistory(body.history);
    const systemPrompt =
      typeof body.systemPrompt === "string" && body.systemPrompt.trim()
        ? body.systemPrompt.trim().slice(0, 2000)
        : "You are SpeakoFlow, a helpful, concise voice assistant. Reply naturally in the same language the user writes (English, Hindi, or Gujarati).";

    const messages = [
      { role: "system", content: systemPrompt },
      ...history,
      { role: "user", content: prompt },
    ];

    let lastError = "Groq request failed.";
    let lastStatus = 502;

    for (let i = 0; i < GROQ_CHAT_MODELS.length; i += 1) {
      const model = GROQ_CHAT_MODELS[i];
      try {
        const upstream = await fetch(
          "https://api.groq.com/openai/v1/chat/completions",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${cfg.groqApiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model,
              messages,
              temperature: 0.4,
              max_tokens: 1024,
            }),
            signal: AbortSignal.timeout(25000),
          },
        );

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
          if (upstream.status === 401 || upstream.status === 403) {
            break;
          }
          continue;
        }

        const data = (await upstream.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          model?: string;
        };
        const reply = data.choices?.[0]?.message?.content?.trim() ?? "";
        if (!reply) {
          lastError = `Groq (${model}) returned an empty response.`;
          continue;
        }

        res.json({
          reply,
          model: data.model ?? model,
          fallbackUsed: i > 0,
        });
        return;
      } catch (err) {
        lastError =
          err instanceof Error
            ? `Groq (${model}) error: ${err.message}`
            : `Groq (${model}) request failed.`;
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

    if (!cfg.groqApiKey) {
      res.status(503).json({
        error:
          "GROQ_API_KEY is not configured in server secrets. Add GROQ_API_KEY to transcribe audio with Groq Whisper.",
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

    const form = new FormData();
    const audioBlob = new Blob([audioBuffer], { type: safeMime });
    form.append("file", audioBlob, `recording.${ext}`);
    form.append("model", cfg.whisperModel);
    if (
      typeof req.query.language === "string" &&
      /^[a-z]{2,3}$/i.test(req.query.language.trim())
    ) {
      form.append("language", req.query.language.trim().toLowerCase());
    }

    try {
      const upstream = await fetch(
        "https://api.groq.com/openai/v1/audio/transcriptions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cfg.groqApiKey}`,
          },
          body: form,
          signal: AbortSignal.timeout(30000),
        },
      );

      if (!upstream.ok) {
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
        res.status(upstream.status === 401 ? 401 : 502).json({
          error: `Groq Whisper (${cfg.whisperModel}) failed: ${detail}`,
          code: "whisper_error",
        });
        return;
      }

      const data = (await upstream.json()) as { text?: string };
      res.json({
        text: (data.text ?? "").trim(),
        model: cfg.whisperModel,
      });
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? `Transcription error: ${err.message}`
            : "Transcription request failed.",
        code: "whisper_error",
      });
    }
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

    const voiceProfile = computeWhisperProfile(loadVoicePrefs());
    const endpoint = `${normalizeV1Base(cfg.kokoroBaseUrl)}/audio/speech`;
    try {
      const upstream = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "kokoro",
          input: text.slice(0, 2000),
          voice,
          speed: voiceProfile.kokoroSpeed,
          response_format: "mp3",
        }),
        signal: AbortSignal.timeout(2500),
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
