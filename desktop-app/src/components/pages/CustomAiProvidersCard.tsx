import React, { useEffect, useState } from "react";
import { Button } from "../ui/Button";
import { SettingsGroup } from "../ui/SettingsGroup";

type StageKey = "chat" | "stt" | "tts";

interface StageState {
  enabled: boolean;
  preset: string;
  baseUrl: string;
  apiKey: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
  model: string;
  voice: string;
  discoveredModels: string[];
}

const PRESETS: Record<
  StageKey,
  Array<{ id: string; label: string; baseUrl: string; defaultModel: string }>
> = {
  chat: [
    { id: "custom", label: "Custom OpenAI-Compatible URL", baseUrl: "", defaultModel: "" },
    { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini" },
    { id: "openrouter", label: "OpenRouter (Claude/GPT/Gemini)", baseUrl: "https://openrouter.ai/api/v1", defaultModel: "anthropic/claude-3.5-sonnet" },
    { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-chat" },
    { id: "gemini", label: "Gemini (OpenAI Endpoint)", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", defaultModel: "gemini-2.5-flash" },
    { id: "ollama", label: "Ollama (Local Offline)", baseUrl: "http://127.0.0.1:11434/v1", defaultModel: "qwen2.5:3b" },
    { id: "lmstudio", label: "LM Studio (Local Offline)", baseUrl: "http://127.0.0.1:1234/v1", defaultModel: "" },
  ],
  stt: [
    { id: "custom", label: "Custom Whisper / STT URL", baseUrl: "", defaultModel: "whisper-1" },
    { id: "openai", label: "OpenAI Whisper", baseUrl: "https://api.openai.com/v1", defaultModel: "whisper-1" },
    { id: "groq", label: "Groq Whisper", baseUrl: "https://api.groq.com/openai/v1", defaultModel: "whisper-large-v3-turbo" },
    { id: "local", label: "Local Whisper Server", baseUrl: "http://127.0.0.1:8000/v1", defaultModel: "Systran/faster-whisper-small" },
  ],
  tts: [
    { id: "custom", label: "Custom TTS URL", baseUrl: "", defaultModel: "tts-1" },
    { id: "kokoro", label: "Kokoro-FastAPI (Local)", baseUrl: "http://127.0.0.1:8880/v1", defaultModel: "kokoro" },
    { id: "openai", label: "OpenAI TTS", baseUrl: "https://api.openai.com/v1", defaultModel: "tts-1" },
    { id: "groq", label: "Groq Orpheus TTS", baseUrl: "https://api.groq.com/openai/v1", defaultModel: "canopylabs/orpheus-v1-english" },
  ],
};

const STAGE_META: Array<{ key: StageKey; title: string; subtitle: string }> = [
  { key: "chat", title: "1. Brain / PC Agent LLM", subtitle: "Handles planning, chat, and PC/Chrome/BlueStacks tool calls" },
  { key: "stt", title: "2. Speech-to-Text (STT)", subtitle: "Transcribes your mic audio in Live Talk & Voice Input" },
  { key: "tts", title: "3. Text-to-Speech (TTS)", subtitle: "Speaks AI replies (falls back to local Kokoro / Windows voice)" },
];

const emptyStage = (): StageState => ({
  enabled: false,
  preset: "custom",
  baseUrl: "",
  apiKey: "",
  hasApiKey: false,
  apiKeyPreview: "",
  model: "",
  voice: "",
  discoveredModels: [],
});

export const CustomAiProvidersCard: React.FC = () => {
  const [open, setOpen] = useState(false);
  const [stages, setStages] = useState<Record<StageKey, StageState>>({
    chat: emptyStage(),
    stt: emptyStage(),
    tts: emptyStage(),
  });
  const [status, setStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const resp = await fetch("/api/custom-ai/config");
        if (!resp.ok) return;
        const data = (await resp.json()) as Record<StageKey, Partial<StageState>>;
        setStages((prev) => ({
          chat: { ...prev.chat, ...data.chat, apiKey: "", discoveredModels: [] },
          stt: { ...prev.stt, ...data.stt, apiKey: "", discoveredModels: [] },
          tts: { ...prev.tts, ...data.tts, apiKey: "", discoveredModels: [] },
        }));
      } catch {
        // Ignore when running without preview server
      }
    })();
  }, []);

  const updateStage = (key: StageKey, patch: Partial<StageState>) => {
    setStages((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  };

  const handleFetchModels = async (key: StageKey) => {
    const st = stages[key];
    setStatus(`Fetching models for ${key.toUpperCase()}...`);
    try {
      const resp = await fetch("/api/custom-ai/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stage: key, baseUrl: st.baseUrl, apiKey: st.apiKey }),
      });
      const data = (await resp.json()) as { models?: string[]; error?: string };
      if (!resp.ok || !data.models) {
        setStatus(data.error || "Failed to fetch models.");
        return;
      }
      updateStage(key, {
        discoveredModels: data.models,
        model: st.model || data.models[0] || "",
      });
      setStatus(`Loaded ${data.models.length} models for ${key.toUpperCase()}.`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Failed to reach provider.");
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setStatus(null);
    try {
      const payload = {
        chat: {
          enabled: stages.chat.enabled,
          preset: stages.chat.preset,
          baseUrl: stages.chat.baseUrl,
          apiKey: stages.chat.apiKey,
          model: stages.chat.model,
        },
        stt: {
          enabled: stages.stt.enabled,
          preset: stages.stt.preset,
          baseUrl: stages.stt.baseUrl,
          apiKey: stages.stt.apiKey,
          model: stages.stt.model,
        },
        tts: {
          enabled: stages.tts.enabled,
          preset: stages.tts.preset,
          baseUrl: stages.tts.baseUrl,
          apiKey: stages.tts.apiKey,
          model: stages.tts.model,
          voice: stages.tts.voice,
        },
      };
      const resp = await fetch("/api/custom-ai/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        config?: Record<StageKey, Partial<StageState>>;
      };
      if (!resp.ok || !data.ok) {
        setStatus(data.error || "Could not save custom AI settings.");
        return;
      }
      if (data.config) {
        setStages((prev) => ({
          chat: { ...prev.chat, ...data.config!.chat, apiKey: "" },
          stt: { ...prev.stt, ...data.config!.stt, apiKey: "" },
          tts: { ...prev.tts, ...data.config!.tts, apiKey: "" },
        }));
      }
      setStatus("Saved locally to gitignored logs/custom_ai_providers.json.");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup
      title="Custom AI Providers (Every Stage: Brain · STT · TTS)"
      className="mt-6"
    >
      <div className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted">
            Plug in any online or offline AI (OpenAI, OpenRouter, DeepSeek, Gemini, Ollama, LM Studio, Kokoro, or any Custom URL) per stage. Keys stay strictly local.
          </p>
          <Button size="sm" variant="secondary" onClick={() => setOpen((v) => !v)}>
            {open ? "Hide Custom AI" : "Configure Custom AI"}
          </Button>
        </div>

        {open && (
          <div className="space-y-4 pt-2 border-t border-hairline">
            {STAGE_META.map(({ key, title, subtitle }) => {
              const st = stages[key];
              const presets = PRESETS[key];
              return (
                <div
                  key={key}
                  className="rounded-xl border border-hairline bg-canvas p-3 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold text-ink">{title}</div>
                      <div className="text-[11px] text-muted">{subtitle}</div>
                    </div>
                    <label className="inline-flex items-center gap-1.5 text-xs text-ink cursor-pointer">
                      <input
                        type="checkbox"
                        checked={st.enabled}
                        onChange={(e) => updateStage(key, { enabled: e.target.checked })}
                        className="accent-accent"
                      />
                      <span>Use Custom AI</span>
                    </label>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    <label className="text-[11px] text-muted space-y-1">
                      <span>Preset</span>
                      <select
                        value={st.preset}
                        onChange={(e) => {
                          const p = presets.find((x) => x.id === e.target.value);
                          updateStage(key, {
                            preset: e.target.value,
                            baseUrl: p?.baseUrl || st.baseUrl,
                            model: p?.defaultModel || st.model,
                          });
                        }}
                        className="w-full rounded-lg border border-hairline bg-surface px-2.5 py-1.5 text-xs text-ink"
                      >
                        {presets.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="text-[11px] text-muted space-y-1">
                      <span>Base URL</span>
                      <input
                        type="text"
                        value={st.baseUrl}
                        onChange={(e) => updateStage(key, { baseUrl: e.target.value })}
                        placeholder="https://api.openai.com/v1 or http://127.0.0.1:11434/v1"
                        className="w-full rounded-lg border border-hairline bg-surface px-2.5 py-1.5 text-xs text-ink"
                      />
                    </label>

                    <label className="text-[11px] text-muted space-y-1">
                      <span>
                        API Key {st.hasApiKey ? `(saved: ${st.apiKeyPreview})` : "(optional for local)"}
                      </span>
                      <input
                        type="password"
                        value={st.apiKey}
                        onChange={(e) => updateStage(key, { apiKey: e.target.value })}
                        placeholder={st.hasApiKey ? "Leave blank to keep saved key" : "sk-... (optional for Ollama/Kokoro)"}
                        className="w-full rounded-lg border border-hairline bg-surface px-2.5 py-1.5 text-xs text-ink"
                      />
                    </label>

                    <div className="text-[11px] text-muted space-y-1">
                      <span>Model</span>
                      <div className="flex gap-1.5">
                        {st.discoveredModels.length > 0 ? (
                          <select
                            value={st.model}
                            onChange={(e) => updateStage(key, { model: e.target.value })}
                            className="flex-1 rounded-lg border border-hairline bg-surface px-2.5 py-1.5 text-xs text-ink"
                          >
                            {st.discoveredModels.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            value={st.model}
                            onChange={(e) => updateStage(key, { model: e.target.value })}
                            placeholder="e.g. gpt-4o-mini, qwen2.5:3b, whisper-1"
                            className="flex-1 rounded-lg border border-hairline bg-surface px-2.5 py-1.5 text-xs text-ink"
                          />
                        )}
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => void handleFetchModels(key)}
                        >
                          Fetch
                        </Button>
                      </div>
                    </div>

                    {key === "tts" && (
                      <label className="text-[11px] text-muted space-y-1 md:col-span-2">
                        <span>Voice ID (optional)</span>
                        <input
                          type="text"
                          value={st.voice}
                          onChange={(e) => updateStage(key, { voice: e.target.value })}
                          placeholder="e.g. af_heart, hf_alpha, alloy, tara"
                          className="w-full rounded-lg border border-hairline bg-surface px-2.5 py-1.5 text-xs text-ink"
                        />
                      </label>
                    )}
                  </div>
                </div>
              );
            })}

            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" onClick={() => void handleSave()} disabled={saving}>
                {saving ? "Saving..." : "Save Custom AI Settings"}
              </Button>
              {status && <span className="text-xs text-muted">{status}</span>}
            </div>
          </div>
        )}
      </div>
    </SettingsGroup>
  );
};
