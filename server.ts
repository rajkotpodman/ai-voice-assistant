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

const GROQ_CHAT_MODELS = [
  "llama-3.3-70b-versatile",
  "openai/gpt-oss-120b",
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

// Safe runtime configuration status (never returns API keys or secrets).
app.get("/api/config/status", (_req: Request, res: Response) => {
  const cfg = getRuntimeConfig();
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
  });
});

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

// Assistant chat proxy -> Groq (llama-3.3-70b-versatile with openai/gpt-oss-120b fallback)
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
          response_format: "mp3",
        }),
        signal: AbortSignal.timeout(2500),
      });

      if (!upstream.ok) {
        res.json({
          fallback: true,
          voice,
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
          reason: "Kokoro returned empty audio.",
        });
        return;
      }

      res.setHeader("Content-Type", contentType);
      res.setHeader("X-TTS-Engine", "kokoro");
      res.setHeader("X-TTS-Voice", voice);
      res.send(audioBytes);
    } catch {
      res.json({
        fallback: true,
        voice,
        reason:
          "Local Kokoro server is not running — falling back to browser speechSynthesis.",
      });
    }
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
