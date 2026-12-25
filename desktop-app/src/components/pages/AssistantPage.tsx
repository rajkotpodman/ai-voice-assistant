import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { Mic, Send, Square, Trash2, Volume2, VolumeX } from "lucide-react";
import { commands } from "@/bindings";
import { isRealTauri } from "@/lib/runtime";
import { publishAvatarState } from "@/lib/avatarState";
import { Button } from "@/components/ui/Button";
import { useSettings } from "@/hooks/useSettings";
import { useSettingCommand } from "@/hooks/useSettingCommand";
import { Page, PageHeader } from "@/components/ui/Page";
import { Switch } from "@/components/ui/Switch";
import { Dialog } from "@/components/ui/Dialog";
import { Hero, HeroShortcut, HeroTitle } from "@/components/ui/Hero";
import { SettingsGroup } from "@/components/ui/SettingsGroup";
import { SettingContainer } from "@/components/ui/SettingContainer";
import { ShortcutInput } from "@/components/settings/ShortcutInput";
import {
  Avatar,
  CharactersSettings,
} from "@/components/settings/assistant/CharactersSettings";
import { LlmModelPicker, VoicePicker } from "@/components/shell/ModelPicker";
import {
  MemoryRow,
  ProfilesRow,
  RemindersRow,
  RepliesRows,
  VisionRows,
  WebSearchRows,
} from "./assistant/AssistantRows";
import { PanelCard } from "./assistant/PanelCard";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  model?: string;
  fallbackUsed?: boolean;
}

interface ConfigStatus {
  groqConfigured: boolean;
  groqPrimaryModel: string;
  groqFallbackModel: string;
  whisperModel: string;
  kokoroVoice: string;
}

type WhisperMode = "auto" | "on" | "off";

interface VoicePrefs {
  wakeWordEnabled: boolean;
  wakeWordModel: string;
  wakeWordThreshold: number;
  whisperMode: WhisperMode;
  whisperVolume: number;
  whisperActive: boolean;
  volume: number;
  rate: number;
  enableFsTool: boolean;
  enableWebTool: boolean;
  firecrawlConfigured?: boolean;
}

const DEFAULT_VOICE_PREFS: VoicePrefs = {
  wakeWordEnabled: true,
  wakeWordModel: "hey_jarvis",
  wakeWordThreshold: 0.55,
  whisperMode: "auto",
  whisperVolume: 0.35,
  whisperActive: false,
  volume: 1.0,
  rate: 1.0,
  enableFsTool: true,
  enableWebTool: true,
  firecrawlConfigured: false,
};

function computeLocalWhisperProfile(mode: WhisperMode, whisperVolume: number) {
  const hour = new Date().getHours();
  const whisperActive = mode === "on" || (mode === "auto" && hour >= 0 && hour < 6);
  const volume = whisperActive ? Math.max(0.05, Math.min(1.0, whisperVolume)) : 1.0;
  const rate = whisperActive ? 0.88 : 1.0;
  return { whisperActive, volume, rate };
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  0: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionErrorEventLike {
  error: string;
}
interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

const KOKORO_VOICES = [
  { id: "af_heart", label: "af_heart (English F · Default)" },
  { id: "af_bella", label: "af_bella (English F)" },
  { id: "af_sarah", label: "af_sarah (English F)" },
  { id: "am_adam", label: "am_adam (English M)" },
  { id: "hf_alpha", label: "hf_alpha (Hindi F)" },
  { id: "hf_beta", label: "hf_beta (Hindi F)" },
  { id: "hm_omega", label: "hm_omega (Hindi M)" },
  { id: "hm_psi", label: "hm_psi (Hindi M)" },
];

function getSpeechRecognitionCtor():
  | (new () => SpeechRecognitionLike)
  | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === "function"
    ? (ctor as new () => SpeechRecognitionLike)
    : null;
}

function pickSupportedAudioMime(): string {
  if (typeof MediaRecorder === "undefined") return "audio/webm";
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return "audio/webm";
}

function describeMicError(err: unknown): string {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name: unknown }).name)
      : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Microphone permission denied. Allow microphone access in your browser/OS settings and try again.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone device was found. Connect a microphone and try again.";
  }
  if (name === "NotReadableError") {
    return "Microphone is busy in another application.";
  }
  return err instanceof Error ? err.message : "Could not access microphone.";
}

export const AssistantPage: React.FC = () => {
  const { t } = useTranslation();
  const { settings, getSetting } = useSettings();
  const run = useSettingCommand();
  const [profilesOpen, setProfilesOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const enabled = settings?.assistant_enabled ?? true;
  const ttsEnabled = settings?.assistant_tts_enabled ?? false;
  const holdToTalk = getSetting("assistant_push_to_talk") ?? true;

  // Interactive Ask & Voice Studio state
  const [configStatus, setConfigStatus] = useState<ConfigStatus | null>(null);
  const [promptInput, setPromptInput] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [selectedVoice, setSelectedVoice] = useState("af_heart");
  const [autoSpeak, setAutoSpeak] = useState(false);
  const [ttsStatus, setTtsStatus] = useState<string | null>(null);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [voicePrefs, setVoicePrefs] = useState<VoicePrefs>(DEFAULT_VOICE_PREFS);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const speechRecRef = useRef<SpeechRecognitionLike | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (isSpeaking) {
      publishAvatarState("speaking");
    } else if (isRecording) {
      publishAvatarState("listening");
    } else if (asking || isTranscribing) {
      publishAvatarState("thinking");
    } else {
      publishAvatarState("idle");
    }
  }, [asking, isRecording, isSpeaking, isTranscribing]);

  const stopAudioPlayback = useCallback(() => {
    if (audioElRef.current) {
      audioElRef.current.pause();
      audioElRef.current.src = "";
      audioElRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    setIsSpeaking(false);
  }, []);

  const stopMicResources = useCallback(() => {
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
    if (speechRecRef.current) {
      try {
        speechRecRef.current.stop();
      } catch {
        // ignore
      }
      speechRecRef.current = null;
    }
  }, []);

  // Load safe server configuration status (no secrets).
  useEffect(() => {
    let active = true;
    fetch("/api/config/status")
      .then((res) => (res.ok ? (res.json() as Promise<ConfigStatus>) : null))
      .then((cfg) => {
        if (!active || !cfg) return;
        setConfigStatus(cfg);
        if (cfg.kokoroVoice) {
          setSelectedVoice(cfg.kokoroVoice);
        }
      })
      .catch(() => {
        // Expected inside standalone Tauri desktop without Express proxy
      });
    fetch("/api/voice/prefs")
      .then((res) => (res.ok ? (res.json() as Promise<VoicePrefs>) : null))
      .then((prefs) => {
        if (active && prefs && (prefs.whisperMode === "auto" || prefs.whisperMode === "on" || prefs.whisperMode === "off")) {
          setVoicePrefs(prefs);
        }
      })
      .catch(() => {
        // Safe fallback inside standalone Tauri desktop
      });
    return () => {
      active = false;
      stopAudioPlayback();
      stopMicResources();
    };
  }, [stopAudioPlayback, stopMicResources]);

  const updateVoicePrefs = useCallback(
    async (
      patch: Partial<
        Pick<
          VoicePrefs,
          "wakeWordEnabled" | "whisperMode" | "whisperVolume" | "enableFsTool" | "enableWebTool"
        >
      >,
    ) => {
      setVoicePrefs((prev) => {
        const nextMode = patch.whisperMode ?? prev.whisperMode;
        const nextVol = patch.whisperVolume ?? prev.whisperVolume;
        const profile = computeLocalWhisperProfile(nextMode, nextVol);
        return { ...prev, ...patch, ...profile };
      });
      try {
        const resp = await fetch("/api/voice/prefs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        if (resp.ok) {
          const updated = (await resp.json()) as VoicePrefs;
          setVoicePrefs(updated);
        }
      } catch {
        // Keep local preference state without console error outside preview server
      }
    },
    [],
  );

  // Listen to Tauri assistant events when running on desktop.
  useEffect(() => {
    if (!isRealTauri()) return;
    let mounted = true;
    const unlisteners: Array<() => void> = [];
    void listen<string>("assistant-token", (e) => {
      if (!mounted) return;
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.role === "assistant" && last.id === "tauri-stream") {
          return [
            ...prev.slice(0, -1),
            { ...last, content: last.content + e.payload },
          ];
        }
        return [
          ...prev,
          {
            id: "tauri-stream",
            role: "assistant",
            content: e.payload,
            model: "tauri-local",
          },
        ];
      });
    }).then((u) => unlisteners.push(u));
    void listen<string>("assistant-done", (e) => {
      if (!mounted) return;
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.role === "assistant" && last.id === "tauri-stream") {
          return [
            ...prev.slice(0, -1),
            {
              ...last,
              id: `a-${Date.now()}`,
              content: e.payload || last.content,
            },
          ];
        }
        return e.payload
          ? [
              ...prev,
              {
                id: `a-${Date.now()}`,
                role: "assistant",
                content: e.payload,
                model: "tauri-local",
              },
            ]
          : prev;
      });
      setAsking(false);
    }).then((u) => unlisteners.push(u));
    void listen<{ code?: string; detail?: string }>("assistant-error", (e) => {
      if (!mounted) return;
      setAskError(
        e.payload?.detail || e.payload?.code || "Assistant request failed.",
      );
      setAsking(false);
    }).then((u) => unlisteners.push(u));
    return () => {
      mounted = false;
      unlisteners.forEach((u) => u());
    };
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, asking]);

  const speakWithBrowserFallback = useCallback(
    (text: string, voiceId: string, reason?: string) => {
      if (typeof window === "undefined" || !("speechSynthesis" in window)) {
        setTtsStatus("Voice playback is unavailable in this browser.");
        setIsSpeaking(false);
        return;
      }
      const profile = computeLocalWhisperProfile(
        voicePrefs.whisperMode,
        voicePrefs.whisperVolume,
      );
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.volume = profile.volume;
      utter.rate = profile.rate;
      const wantsHindi =
        voiceId.startsWith("hf_") ||
        voiceId.startsWith("hm_") ||
        /[\u0900-\u097F]/.test(text);
      const availableVoices = window.speechSynthesis.getVoices();
      const matchedVoice = wantsHindi
        ? availableVoices.find((v) => v.lang.toLowerCase().startsWith("hi"))
        : availableVoices.find((v) => v.lang.toLowerCase().startsWith("en"));
      if (matchedVoice) {
        utter.voice = matchedVoice;
        utter.lang = matchedVoice.lang;
      } else if (wantsHindi) {
        utter.lang = "hi-IN";
      }
      utter.onstart = () => setIsSpeaking(true);
      utter.onend = () => setIsSpeaking(false);
      utter.onerror = () => {
        setIsSpeaking(false);
        setTtsStatus("Browser speech synthesis failed.");
      };
      setIsSpeaking(true);
      window.speechSynthesis.speak(utter);
      const whisperNote = profile.whisperActive
        ? ` · Whisper Mode (${Math.round(profile.volume * 100)}% vol)`
        : "";
      setTtsStatus(
        (reason ||
          `Local Kokoro not running — speaking with browser voice (${matchedVoice?.name ?? utter.lang})`) +
          `${whisperNote}.`,
      );
    },
    [voicePrefs.whisperMode, voicePrefs.whisperVolume],
  );

  const handleSpeakReply = useCallback(
    async (explicitText?: string) => {
      if (isSpeaking && !explicitText) {
        stopAudioPlayback();
        setTtsStatus("Playback stopped.");
        return;
      }
      const lastAssistant = [...messages]
        .reverse()
        .find((m) => m.role === "assistant");
      const text =
        (explicitText ?? lastAssistant?.content ?? "").trim() ||
        "Hello! SpeakoFlow voice reply is working.";
      const profile = computeLocalWhisperProfile(
        voicePrefs.whisperMode,
        voicePrefs.whisperVolume,
      );

      stopAudioPlayback();
      setTtsStatus(`Synthesizing with ${selectedVoice}...`);

      // 1) Try local Kokoro via backend proxy (fails fast if offline)
      try {
        const resp = await fetch("/api/tts/speak", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, voice: selectedVoice }),
        });

        const contentType = resp.headers.get("content-type") ?? "";
        if (resp.ok && contentType.startsWith("audio/")) {
          const blob = await resp.blob();
          const url = URL.createObjectURL(blob);
          audioUrlRef.current = url;
          const audio = new Audio(url);
          audio.volume = profile.volume;
          audio.playbackRate = profile.rate;
          audioElRef.current = audio;
          audio.onended = () => stopAudioPlayback();
          audio.onerror = () => {
            stopAudioPlayback();
            speakWithBrowserFallback(
              text,
              selectedVoice,
              "Kokoro audio could not play — switched to browser voice.",
            );
          };
          setIsSpeaking(true);
          await audio.play();
          const whisperNote = profile.whisperActive
            ? ` · Whisper Mode (${Math.round(profile.volume * 100)}% vol)`
            : "";
          setTtsStatus(`Speaking via local Kokoro (${selectedVoice})${whisperNote}.`);
          return;
        }
      } catch {
        // Fall through to native Tauri TTS or browser speechSynthesis
      }

      // 2) On real Tauri desktop, try Tauri TTS before browser fallback
      if (isRealTauri()) {
        try {
          const res = await commands.assistantTestTts(text);
          if (res.status === "ok") {
            setTtsStatus(`Spoke reply via desktop TTS (${selectedVoice}).`);
            return;
          }
        } catch {
          // Fall through to browser speechSynthesis
        }
      }

      // 3) Instant browser speechSynthesis fallback
      speakWithBrowserFallback(text, selectedVoice);
    },
    [
      isSpeaking,
      messages,
      selectedVoice,
      speakWithBrowserFallback,
      stopAudioPlayback,
      voicePrefs.whisperMode,
      voicePrefs.whisperVolume,
    ],
  );

  const handleDirectAsk = async () => {
    const q = promptInput.trim();
    if (!q || asking) return;
    setAsking(true);
    setAskError(null);
    setPromptInput("");

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      content: q,
    };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);

    try {
      const resp = await fetch("/api/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: q,
          history: messages.map((m) => ({ role: m.role, content: m.content })),
        }),
      });
      const contentType = resp.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const data = (await resp.json()) as {
          reply?: string;
          model?: string;
          fallbackUsed?: boolean;
          error?: string;
        };
        if (!resp.ok || !data.reply) {
          setAskError(
            data.error || `Groq request failed (HTTP ${resp.status}).`,
          );
          setAsking(false);
          return;
        }
        const assistantMsg: ChatMessage = {
          id: `a-${Date.now()}`,
          role: "assistant",
          content: data.reply,
          model: data.model,
          fallbackUsed: data.fallbackUsed,
        };
        setMessages((prev) => [...prev, assistantMsg]);
        setAsking(false);
        if (autoSpeak) {
          void handleSpeakReply(data.reply);
        }
        return;
      }
    } catch (err) {
      if (!isRealTauri()) {
        setAskError(
          err instanceof Error
            ? `Could not reach assistant server: ${err.message}`
            : "Could not reach assistant server.",
        );
        setAsking(false);
        return;
      }
    }

    // Real Tauri desktop fallback
    try {
      const res = await commands.assistantSendText(q);
      if (res.status !== "ok") {
        setAskError(String(res.error));
        setAsking(false);
      }
    } catch (err) {
      setAskError(err instanceof Error ? err.message : String(err));
      setAsking(false);
    }
  };

  const startBrowserSpeechFallback = () => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setMicError(
        "Voice transcription requires GROQ_API_KEY for Groq Whisper or a browser with Web Speech API support.",
      );
      setIsRecording(false);
      setVoiceStatus(null);
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = "en-US";
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      speechRecRef.current = rec;
      setIsRecording(true);
      setVoiceStatus("Listening with browser speech recognition...");
      rec.onresult = (event) => {
        const transcript = event.results?.[0]?.[0]?.transcript?.trim() ?? "";
        if (transcript) {
          setPromptInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
          setVoiceStatus("Voice inserted into input box.");
        } else {
          setVoiceStatus("No speech detected. Try again.");
        }
      };
      rec.onerror = (event) => {
        if (event.error === "not-allowed") {
          setMicError(
            "Microphone permission denied. Allow mic access in browser settings.",
          );
        } else {
          setMicError(`Browser speech error: ${event.error}`);
        }
        setIsRecording(false);
        setVoiceStatus(null);
      };
      rec.onend = () => {
        setIsRecording(false);
        speechRecRef.current = null;
      };
      rec.start();
    } catch (err) {
      setMicError(describeMicError(err));
      setIsRecording(false);
      setVoiceStatus(null);
    }
  };

  const handleToggleVoiceInput = async () => {
    setMicError(null);

    if (isRecording) {
      if (speechRecRef.current) {
        speechRecRef.current.stop();
        return;
      }
      if (
        mediaRecorderRef.current &&
        mediaRecorderRef.current.state !== "inactive"
      ) {
        mediaRecorderRef.current.stop();
      }
      return;
    }

    // Check browser mic capability
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      if (isRealTauri()) {
        try {
          await commands.assistantToggleVoice();
          setVoiceStatus("Toggled desktop voice capture.");
          return;
        } catch (err) {
          setMicError(describeMicError(err));
          return;
        }
      }
      startBrowserSpeechFallback();
      return;
    }

    // Prefer Groq Whisper when configured; otherwise fall back directly to Web Speech API
    if (configStatus && !configStatus.groqConfigured && getSpeechRecognitionCtor()) {
      startBrowserSpeechFallback();
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      const mimeType = pickSupportedAudioMime();
      const recorder = new MediaRecorder(stream, { mimeType });
      mediaRecorderRef.current = recorder;
      chunksRef.current = [];

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };

      recorder.onerror = () => {
        setMicError("Audio recording failed. Please try again.");
        setIsRecording(false);
        setVoiceStatus(null);
        stopMicResources();
      };

      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mimeType });
        chunksRef.current = [];
        stopMicResources();
        setIsRecording(false);

        if (blob.size < 200) {
          setVoiceStatus("Recording was too short. Hold and speak clearly.");
          return;
        }

        setIsTranscribing(true);
        setVoiceStatus(
          `Transcribing via Groq Whisper (${configStatus?.whisperModel ?? "whisper-large-v3-turbo"})...`,
        );

        fetch(
          `/api/assistant/transcribe?mime=${encodeURIComponent(mimeType.split(";")[0] ?? "audio/webm")}`,
          {
            method: "POST",
            headers: {
              "Content-Type": mimeType.split(";")[0] || "audio/webm",
            },
            body: blob,
          },
        )
          .then(async (resp) => {
            const data = (await resp.json()) as {
              text?: string;
              error?: string;
              model?: string;
              code?: string;
            };
            if (!resp.ok) {
              if (data.code === "missing_api_key") {
                setMicError(
                  "GROQ_API_KEY is not set for Whisper transcription. Add GROQ_API_KEY in secrets or use browser speech recognition.",
                );
              } else {
                setMicError(
                  data.error || `Transcription failed (HTTP ${resp.status}).`,
                );
              }
              setVoiceStatus(null);
              return;
            }
            const text = (data.text ?? "").trim();
            if (text) {
              setPromptInput((prev) => (prev ? `${prev} ${text}` : text));
              setVoiceStatus(`Transcribed with ${data.model ?? "Whisper"}.`);
            } else {
              setVoiceStatus("No speech detected in recording.");
            }
          })
          .catch((err) => {
            setMicError(
              err instanceof Error
                ? `Transcription error: ${err.message}`
                : "Transcription request failed.",
            );
            setVoiceStatus(null);
          })
          .finally(() => {
            setIsTranscribing(false);
          });
      };

      recorder.start();
      setIsRecording(true);
      setVoiceStatus("Recording... click Stop when finished speaking.");
    } catch (err) {
      setMicError(describeMicError(err));
      setIsRecording(false);
      setVoiceStatus(null);
      stopMicResources();
    }
  };

  const setEnabled = async (value: boolean) => {
    setSwitching(true);
    await run(commands.setAssistantEnabled(value));
    setSwitching(false);
  };

  return (
    <Page>
      <PageHeader
        title={t("nav.assistant")}
        description={t("assistantPage.description")}
        actions={
          <div className="inline-flex items-center gap-2.5 text-sm font-medium text-ink">
            <span aria-hidden="true">
              {enabled ? t("common.on") : t("common.off")}
            </span>
            <Switch
              checked={enabled}
              onChange={(value) => void setEnabled(value)}
              disabled={switching}
              label={t("settings.assistant.enable.label")}
            />
          </div>
        }
      />

      {!enabled ? (
        <p className="rounded-2xl border border-hairline bg-surface-muted px-5 py-4 text-sm text-body">
          {t("assistantPage.offNotice")}
        </p>
      ) : (
        <>
          <Hero
            art="assistant"
            title={<HeroTitle i18nKey="assistantPage.hero.title" />}
            subtitle={t("assistantPage.hero.subtitle")}
            actions={
              <div className="flex flex-wrap gap-x-9 gap-y-5">
                <HeroShortcut
                  label={t("assistantPage.hero.ask")}
                  hint={
                    holdToTalk
                      ? t("assistantPage.hero.askHoldShort")
                      : t("assistantPage.hero.askTapShort")
                  }
                >
                  <ShortcutInput
                    shortcutId="assistant"
                    bare
                    finish="hero"
                    size="lg"
                  />
                </HeroShortcut>
                <HeroShortcut
                  label={t("assistantPage.hero.callLabel")}
                  hint={t("assistantPage.hero.callShort")}
                >
                  <ShortcutInput
                    shortcutId="assistant_call"
                    bare
                    finish="hero"
                    size="lg"
                  />
                </HeroShortcut>
              </div>
            }
          />

          <SettingsGroup
            className="mt-6"
            title="Ask & Voice Studio"
            description={
              configStatus
                ? configStatus.groqConfigured
                  ? `Groq online (${configStatus.groqPrimaryModel} -> ${configStatus.groqFallbackModel}) · Whisper: ${configStatus.whisperModel}`
                  : "GROQ_API_KEY not configured yet — add it in secrets for live Groq replies & Whisper transcription. Browser voice fallback remains ready."
                : "Type a prompt or use voice input. Replies use Groq online and Kokoro or browser voice output."
            }
          >
            <div className="space-y-3 p-4">
              {/* Conversation thread */}
              {messages.length > 0 && (
                <div className="max-h-72 space-y-2.5 overflow-y-auto rounded-xl border border-hairline bg-canvas p-3">
                  {messages.map((msg) => (
                    <div
                      key={msg.id}
                      data-testid={
                        msg.role === "assistant"
                          ? "assistant-direct-reply"
                          : "assistant-direct-user"
                      }
                      className={`rounded-xl px-3.5 py-2.5 text-sm whitespace-pre-wrap ${
                        msg.role === "user"
                          ? "ms-auto max-w-[85%] bg-accent/12 text-ink"
                          : "me-auto max-w-[90%] border border-hairline bg-surface-muted text-ink"
                      }`}
                    >
                      <div className="mb-1 flex items-center justify-between gap-2 text-[11px] font-medium text-muted">
                        <span>
                          {msg.role === "user" ? "You" : "Assistant"}
                          {msg.model ? ` · ${msg.model}` : ""}
                          {msg.fallbackUsed ? " (fallback)" : ""}
                        </span>
                        {msg.role === "assistant" && (
                          <button
                            type="button"
                            onClick={() => void handleSpeakReply(msg.content)}
                            className="inline-flex items-center gap-1 text-xs text-muted hover:text-ink cursor-pointer"
                            title="Speak this reply"
                          >
                            <Volume2 size={13} />
                            <span>Speak</span>
                          </button>
                        )}
                      </div>
                      {msg.content}
                    </div>
                  ))}
                  {asking && (
                    <div className="me-auto rounded-xl border border-hairline bg-surface-muted px-3.5 py-2 text-xs text-muted">
                      Thinking via Groq...
                    </div>
                  )}
                  <div ref={messagesEndRef} />
                </div>
              )}

              {/* Prompt input + Send + Mic */}
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  data-testid="assistant-direct-input"
                  value={promptInput}
                  onChange={(e) => setPromptInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleDirectAsk();
                    }
                  }}
                  placeholder="Type a prompt and press Enter (or click Mic to speak)..."
                  className="min-w-[200px] flex-1 rounded-xl border border-hairline bg-canvas px-3.5 py-2 text-sm text-ink placeholder:text-muted focus:border-accent focus:outline-none"
                />
                <Button
                  size="sm"
                  disabled={asking || !promptInput.trim()}
                  onClick={() => void handleDirectAsk()}
                >
                  <Send size={14} className="me-1.5" />
                  {asking ? "Thinking..." : "Send"}
                </Button>
                <Button
                  size="sm"
                  variant={isRecording ? "danger" : "secondary"}
                  disabled={isTranscribing}
                  onClick={() => void handleToggleVoiceInput()}
                >
                  {isRecording ? (
                    <>
                      <Square size={14} className="me-1.5" />
                      Stop
                    </>
                  ) : (
                    <>
                      <Mic size={14} className="me-1.5" />
                      {isTranscribing ? "Transcribing..." : "Voice Input"}
                    </>
                  )}
                </Button>
                {messages.length > 0 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      stopAudioPlayback();
                      setMessages([]);
                      setAskError(null);
                      setTtsStatus(null);
                    }}
                    title="Clear conversation"
                  >
                    <Trash2 size={14} />
                  </Button>
                )}
              </div>

              {/* Voice output selector & Speak Reply button */}
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <label className="flex items-center gap-2 text-xs text-muted">
                  <span>Voice (KOKORO_VOICE):</span>
                  <select
                    value={selectedVoice}
                    onChange={(e) => setSelectedVoice(e.target.value)}
                    className="rounded-lg border border-hairline bg-canvas px-2.5 py-1.5 text-xs text-ink focus:border-accent focus:outline-none"
                  >
                    {KOKORO_VOICES.map((voice) => (
                      <option key={voice.id} value={voice.id}>
                        {voice.label}
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void handleSpeakReply()}
                >
                  {isSpeaking ? (
                    <>
                      <VolumeX size={14} className="me-1.5" />
                      Stop Voice
                    </>
                  ) : (
                    <>
                      <Volume2 size={14} className="me-1.5" />
                      Speak Reply
                    </>
                  )}
                </Button>
                <label className="inline-flex items-center gap-1.5 text-xs text-muted cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoSpeak}
                    onChange={(e) => setAutoSpeak(e.target.checked)}
                    className="accent-accent"
                  />
                  <span>Auto-speak replies</span>
                </label>
                <label className="flex items-center gap-2 text-xs text-muted">
                  <span>Whisper Mode:</span>
                  <select
                    aria-label="Whisper Mode"
                    value={voicePrefs.whisperMode}
                    onChange={(e) =>
                      void updateVoicePrefs({
                        whisperMode: e.target.value as WhisperMode,
                      })
                    }
                    className="rounded-lg border border-hairline bg-canvas px-2 py-1.5 text-xs text-ink focus:border-accent focus:outline-none"
                  >
                    <option value="auto">Auto (00:00–06:00)</option>
                    <option value="on">
                      On ({Math.round(voicePrefs.whisperVolume * 100)}%)
                    </option>
                    <option value="off">Off</option>
                  </select>
                </label>
                <label
                  className="inline-flex items-center gap-1.5 text-xs text-muted cursor-pointer"
                  title={`Wake word model: ${voicePrefs.wakeWordModel} (threshold ${voicePrefs.wakeWordThreshold})`}
                >
                  <input
                    type="checkbox"
                    checked={voicePrefs.wakeWordEnabled}
                    onChange={(e) =>
                      void updateVoicePrefs({ wakeWordEnabled: e.target.checked })
                    }
                    className="accent-accent"
                  />
                  <span>Wake Word ({voicePrefs.wakeWordModel})</span>
                </label>
                <label
                  className="inline-flex items-center gap-1.5 text-xs text-muted cursor-pointer"
                  title="Search and manage files in Desktop, Documents, and Downloads"
                >
                  <input
                    type="checkbox"
                    checked={voicePrefs.enableFsTool}
                    onChange={(e) =>
                      void updateVoicePrefs({ enableFsTool: e.target.checked })
                    }
                    className="accent-accent"
                  />
                  <span>File Search</span>
                </label>
                <label
                  className="inline-flex items-center gap-1.5 text-xs text-muted cursor-pointer"
                  title={
                    voicePrefs.firecrawlConfigured
                      ? "Live web search & scrape via Firecrawl"
                      : "Firecrawl API key not configured (set FIRECRAWL_API_KEY in .env)"
                  }
                >
                  <input
                    type="checkbox"
                    checked={voicePrefs.enableWebTool}
                    onChange={(e) =>
                      void updateVoicePrefs({ enableWebTool: e.target.checked })
                    }
                    className="accent-accent"
                  />
                  <span>Web Search (Firecrawl)</span>
                </label>
              </div>
              {voicePrefs.whisperActive && (
                <p className="text-xs text-muted">
                  Midnight Whisper Mode is active ({Math.round(voicePrefs.volume * 100)}% volume, softened tone).
                </p>
              )}

              {/* Inline feedback messages (never fail silently) */}
              {askError && (
                <p
                  role="alert"
                  className="rounded-lg border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
                >
                  {askError}
                </p>
              )}
              {micError && (
                <p
                  role="alert"
                  className="rounded-lg border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
                >
                  {micError}
                </p>
              )}
              {voiceStatus && (
                <p className="text-xs text-muted">{voiceStatus}</p>
              )}
              {ttsStatus && <p className="text-xs text-muted">{ttsStatus}</p>}
            </div>
          </SettingsGroup>

          <SettingsGroup className="mt-6">
            <SettingContainer
              title={t("assistantPage.models.assistant")}
              description={t("assistantPage.tips.thinksWith")}
              grouped={true}
            >
              <LlmModelPicker role="assistant" />
            </SettingContainer>
            <SettingContainer
              title={t("assistantPage.models.voice")}
              description={t("assistantPage.tips.speaks")}
              grouped={true}
            >
              <div className="flex items-center gap-3">
                {ttsEnabled && <VoicePicker className="w-[15rem]" />}
                <Switch
                  checked={ttsEnabled}
                  onChange={(value) =>
                    void run(commands.setAssistantTtsEnabled(value))
                  }
                  label={t("settings.assistant.tts.enableLabel")}
                />
              </div>
            </SettingContainer>
          </SettingsGroup>

          <section className="mt-10 space-y-8">
            <SettingsGroup title={t("assistantPage.features.title")}>
              <VisionRows />
              <WebSearchRows />
              <RemindersRow />
            </SettingsGroup>
            <SettingsGroup title={t("assistantPage.groups.personal")}>
              <MemoryRow />
              <ProfilesRow
                onManage={() => setProfilesOpen(true)}
                avatar={(character, size) => (
                  <Avatar character={character} size={size} />
                )}
              />
            </SettingsGroup>
            <SettingsGroup title={t("assistantPage.groups.replies")}>
              <RepliesRows />
            </SettingsGroup>
            <PanelCard />
          </section>
        </>
      )}

      <Dialog
        open={profilesOpen}
        onClose={() => setProfilesOpen(false)}
        size="settings"
        title={t("assistantPage.features.profiles.title")}
        description={t("assistantPage.features.profiles.description")}
        bodyClassName="border-t border-hairline"
      >
        <CharactersSettings />
      </Dialog>
    </Page>
  );
};
