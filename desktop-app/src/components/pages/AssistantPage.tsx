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
import { CustomAiProvidersCard } from "./CustomAiProvidersCard";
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
  toolsUsed?: string[];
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
  const [continuousMode, setContinuousMode] = useState(false);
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
  const messagesRef = useRef<ChatMessage[]>([]);
  const continuousRef = useRef(false);
  const askingRef = useRef(false);
  const isRecordingRef = useRef(false);
  const isTranscribingRef = useRef(false);
  const silentRoundsRef = useRef(0);
  const vadTimerRef = useRef<number | null>(null);
  const vadCtxRef = useRef<AudioContext | null>(null);
  const bargeInTimerRef = useRef<number | null>(null);
  const bargeInCtxRef = useRef<AudioContext | null>(null);
  const bargeInStreamRef = useRef<MediaStream | null>(null);
  const playbackResolveRef = useRef<(() => void) | null>(null);
  const startVoiceRef = useRef<() => Promise<void>>(async () => {});

  messagesRef.current = messages;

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
    if (playbackResolveRef.current) {
      const resolve = playbackResolveRef.current;
      playbackResolveRef.current = null;
      resolve();
    }
  }, []);

  const stopBargeInMonitor = useCallback(() => {
    if (bargeInTimerRef.current !== null) {
      window.clearInterval(bargeInTimerRef.current);
      bargeInTimerRef.current = null;
    }
    if (bargeInCtxRef.current) {
      void bargeInCtxRef.current.close().catch(() => {});
      bargeInCtxRef.current = null;
    }
    if (bargeInStreamRef.current) {
      bargeInStreamRef.current.getTracks().forEach((track) => track.stop());
      bargeInStreamRef.current = null;
    }
  }, []);

  const startBargeInMonitor = useCallback(
    (onInterrupt: () => void) => {
      let active = true;
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices?.getUserMedia ||
        typeof AudioContext === "undefined"
      ) {
        return () => {
          active = false;
        };
      }
      void navigator.mediaDevices
        .getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        })
        .then((stream) => {
          if (!active) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          bargeInStreamRef.current = stream;
          const ctx = new AudioContext();
          bargeInCtxRef.current = ctx;
          const src = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 1024;
          src.connect(analyser);
          const buf = new Uint8Array(analyser.fftSize);
          let speechFrames = 0;
          let elapsedMs = 0;
          bargeInTimerRef.current = window.setInterval(() => {
            if (!active) return;
            elapsedMs += 100;
            // Grace period so initial speaker output doesn't false-trigger
            if (elapsedMs < 700) return;
            analyser.getByteTimeDomainData(buf);
            let sum = 0;
            for (let i = 0; i < buf.length; i++) {
              const v = (buf[i] - 128) / 128;
              sum += v * v;
            }
            const rms = Math.sqrt(sum / buf.length);
            if (rms > 0.055) {
              speechFrames += 1;
              if (speechFrames >= 3) {
                active = false;
                stopBargeInMonitor();
                onInterrupt();
              }
            } else {
              speechFrames = 0;
            }
          }, 100);
        })
        .catch(() => {
          // Mic unavailable for barge-in; normal post-reply listening still works
        });

      return () => {
        active = false;
        stopBargeInMonitor();
      };
    },
    [stopBargeInMonitor],
  );

  const stopMicResources = useCallback(() => {
    stopBargeInMonitor();
    if (vadTimerRef.current !== null) {
      window.clearInterval(vadTimerRef.current);
      vadTimerRef.current = null;
    }
    if (vadCtxRef.current) {
      void vadCtxRef.current.close().catch(() => {});
      vadCtxRef.current = null;
    }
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
      const wantsFemale = voiceId.includes("f_");
      const availableVoices = window.speechSynthesis.getVoices();
      const genderPattern = wantsFemale
        ? /\b(zira|heera|kalpana|swara|aria|jenny|hazel|samantha|female)\b/i
        : /\b(david|ravi|mark|madhur|guy|george|male)\b/i;
      const pickVoice = (langPrefix: string) => {
        const langMatches = availableVoices.filter((v) =>
          v.lang.toLowerCase().startsWith(langPrefix)
        );
        return (
          langMatches.find((v) => genderPattern.test(v.name)) ||
          langMatches[0]
        );
      };
      const matchedVoice =
        (wantsHindi ? pickVoice("hi") : undefined) ||
        pickVoice("en") ||
        availableVoices.find((v) => genderPattern.test(v.name));
      if (matchedVoice) {
        utter.voice = matchedVoice;
        utter.lang = matchedVoice.lang;
      } else if (wantsHindi) {
        utter.lang = "hi-IN";
      }
      utter.onstart = () => setIsSpeaking(true);
      setIsSpeaking(true);
      const whisperNote = profile.whisperActive
        ? ` · Whisper Mode (${Math.round(profile.volume * 100)}% vol)`
        : "";
      setTtsStatus(
        (reason ||
          `Local Kokoro not running — speaking with browser voice (${matchedVoice?.name ?? utter.lang})`) +
          `${whisperNote}.`,
      );
      return new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (playbackResolveRef.current === finish) {
            playbackResolveRef.current = null;
          }
          setIsSpeaking(false);
          resolve();
        };
        playbackResolveRef.current = finish;
        const safetyMs = Math.min(30000, Math.max(4000, text.length * 95));
        const timer = window.setTimeout(finish, safetyMs);
        utter.onend = () => {
          window.clearTimeout(timer);
          finish();
        };
        utter.onerror = (ev) => {
          window.clearTimeout(timer);
          const errCode = (ev as SpeechSynthesisErrorEvent | undefined)?.error;
          if (errCode !== "interrupted" && errCode !== "canceled") {
            setTtsStatus("Browser speech synthesis failed.");
          }
          finish();
        };
        window.setTimeout(() => {
          if (!settled) {
            window.speechSynthesis.speak(utter);
          }
        }, 40);
      });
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
          setIsSpeaking(true);
          const whisperNote = profile.whisperActive
            ? ` · Whisper Mode (${Math.round(profile.volume * 100)}% vol)`
            : "";
          setTtsStatus(`Speaking via local Kokoro (${selectedVoice})${whisperNote}.`);
          await new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              if (playbackResolveRef.current === finish) {
                playbackResolveRef.current = null;
              }
              resolve();
            };
            playbackResolveRef.current = finish;
            audio.onended = () => {
              stopAudioPlayback();
              finish();
            };
            audio.onerror = () => {
              stopAudioPlayback();
              speakWithBrowserFallback(
                text,
                selectedVoice,
                "Kokoro audio could not play — switched to browser voice.",
              );
              finish();
            };
            audio.play().catch(() => {
              stopAudioPlayback();
              finish();
            });
          });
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
      await speakWithBrowserFallback(text, selectedVoice);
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

  const sendPromptText = useCallback(
    async (rawText: string) => {
      const q = rawText.trim();
      if (!q) return;
      if (/^(stop|stop talking|stop speaking|end live talk|pause|quiet|shut up|band karo|ruk jao|chup)\.?$/i.test(q)) {
        continuousRef.current = false;
        setContinuousMode(false);
        stopAudioPlayback();
        stopMicResources();
        isRecordingRef.current = false;
        setIsRecording(false);
        setPromptInput("");
        setVoiceStatus("Live Talk stopped.");
        return;
      }
      if (askingRef.current) return;
      askingRef.current = true;
      setAsking(true);
      setAskError(null);
      setPromptInput("");

      const userMsg: ChatMessage = {
        id: `u-${Date.now()}`,
        role: "user",
        content: q,
      };
      const priorHistory = messagesRef.current.map((m) => ({
        role: m.role,
        content: m.content,
      }));
      setMessages((prev) => [...prev, userMsg]);

      try {
        const resp = await fetch("/api/assistant/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt: q,
            history: priorHistory,
          }),
        });
        const contentType = resp.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
          const data = (await resp.json()) as {
            reply?: string;
            model?: string;
            fallbackUsed?: boolean;
            toolsUsed?: string[];
            error?: string;
          };
          if (!resp.ok || !data.reply) {
            setAskError(
              data.error || `Groq request failed (HTTP ${resp.status}).`,
            );
            askingRef.current = false;
            setAsking(false);
            return;
          }
          const assistantMsg: ChatMessage = {
            id: `a-${Date.now()}`,
            role: "assistant",
            content: data.reply,
            model: data.model,
            fallbackUsed: data.fallbackUsed,
            toolsUsed: data.toolsUsed,
          };
          setMessages((prev) => [...prev, assistantMsg]);
          askingRef.current = false;
          setAsking(false);
          if (autoSpeak || continuousRef.current) {
            let bargedIn = false;
            const stopBargeIn = continuousRef.current
              ? startBargeInMonitor(() => {
                  bargedIn = true;
                  setVoiceStatus("Interrupted — listening to you...");
                  stopAudioPlayback();
                })
              : () => {};
            try {
              await handleSpeakReply(data.reply);
            } finally {
              stopBargeIn();
            }
            if (continuousRef.current) {
              if (bargedIn) {
                setVoiceStatus("Interrupted — listening to you...");
                void startVoiceRef.current();
              } else {
                // Brief cooldown so speaker echo decays before mic re-opens
                await new Promise((r) => window.setTimeout(r, 450));
                if (continuousRef.current) {
                  setVoiceStatus("Live Talk: listening for your next question...");
                  void startVoiceRef.current();
                }
              }
            }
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
    },
    [asking, autoSpeak, handleSpeakReply, messages, startBargeInMonitor, stopAudioPlayback],
  );

  const handleDirectAsk = async () => {
    await sendPromptText(promptInput);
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
          if (continuousRef.current) {
            setVoiceStatus(`Heard: "${transcript}" — sending...`);
            void sendPromptText(transcript);
          } else {
            setPromptInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
            setVoiceStatus("Voice inserted into input box.");
          }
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

    if (isRecordingRef.current || mediaRecorderRef.current?.state === "recording") {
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
        isRecordingRef.current = false;
        setIsRecording(false);
        setVoiceStatus(null);
        stopMicResources();
      };

      let vadHeardSpeech = false;
      let timedOutSilent = false;
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mimeType });
        chunksRef.current = [];
        stopMicResources();
        isRecordingRef.current = false;
        setIsRecording(false);

        if (continuousRef.current && timedOutSilent && !vadHeardSpeech) {
          silentRoundsRef.current += 1;
          if (silentRoundsRef.current >= 3) {
            continuousRef.current = false;
            setContinuousMode(false);
            setVoiceStatus("Live Talk paused (no speech detected). Click Live Talk to resume.");
          } else {
            setVoiceStatus("Live Talk: still listening... speak whenever ready.");
            window.setTimeout(() => {
              if (continuousRef.current) void startVoiceRef.current();
            }, 150);
          }
          return;
        }
        silentRoundsRef.current = 0;

        if (blob.size < 50) {
          if (continuousRef.current) {
            setVoiceStatus("Live Talk: still listening...");
            window.setTimeout(() => {
              if (continuousRef.current) void startVoiceRef.current();
            }, 200);
          } else {
            setVoiceStatus("Recording was too short. Hold and speak clearly.");
          }
          return;
        }

        isTranscribingRef.current = true;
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
            isTranscribingRef.current = false;
            setIsTranscribing(false);
            const isSilenceHallucination =
              text.length < 2 ||
              /^(thank you\.?|thanks for watching\.?|you\.?|bye\.?|\.+)$/i.test(text);
            if (text && !(continuousRef.current && isSilenceHallucination)) {
              silentRoundsRef.current = 0;
              if (continuousRef.current) {
                setVoiceStatus(`Heard: "${text}" — sending...`);
                void sendPromptText(text);
              } else {
                setPromptInput((prev) => (prev ? `${prev} ${text}` : text));
                setVoiceStatus(`Transcribed with ${data.model ?? "Whisper"}.`);
              }
            } else {
              if (continuousRef.current) {
                silentRoundsRef.current += 1;
                if (silentRoundsRef.current >= 3) {
                  continuousRef.current = false;
                  setContinuousMode(false);
                  setVoiceStatus("Live Talk paused (only silence/noise heard). Click Live Talk to resume.");
                } else {
                  setVoiceStatus("Live Talk listening... speak whenever ready.");
                  window.setTimeout(() => {
                    if (continuousRef.current) void startVoiceRef.current();
                  }, 200);
                }
              } else {
                setVoiceStatus("No speech detected in recording.");
              }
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
            isTranscribingRef.current = false;
            setIsTranscribing(false);
          });
      };

      recorder.start(250);
      isRecordingRef.current = true;
      setIsRecording(true);
      setVoiceStatus(
        continuousRef.current
          ? "Live Talk listening... speak naturally (auto-sends on pause)."
          : "Recording... click Stop when finished speaking.",
      );

      // Silence VAD auto-stop for hands-free Live Talk mode
      if (continuousRef.current && typeof AudioContext !== "undefined") {
        try {
          const ctx = new AudioContext();
          vadCtxRef.current = ctx;
          const src = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 1024;
          src.connect(analyser);
          const buf = new Uint8Array(analyser.fftSize);
          let speechFrames = 0;
          let silenceMs = 0;
          let totalMs = 0;
          vadTimerRef.current = window.setInterval(() => {
            if (!mediaRecorderRef.current || mediaRecorderRef.current.state !== "recording") return;
            analyser.getByteTimeDomainData(buf);
            let sum = 0;
            for (let i = 0; i < buf.length; i++) {
              const v = (buf[i] - 128) / 128;
              sum += v * v;
            }
            const rms = Math.sqrt(sum / buf.length);
            totalMs += 100;
            if (rms > 0.008) {
              speechFrames += 1;
              if (speechFrames >= 2) {
                vadHeardSpeech = true;
              }
              silenceMs = 0;
            } else if (vadHeardSpeech) {
              silenceMs += 100;
              if (silenceMs >= 1400) {
                if (vadTimerRef.current !== null) {
                  window.clearInterval(vadTimerRef.current);
                  vadTimerRef.current = null;
                }
                mediaRecorderRef.current.stop();
              }
            } else {
              speechFrames = 0;
              if (totalMs >= 10000) {
                timedOutSilent = true;
                if (vadTimerRef.current !== null) {
                  window.clearInterval(vadTimerRef.current);
                  vadTimerRef.current = null;
                }
                mediaRecorderRef.current.stop();
              }
            }
          }, 100);
        } catch {
          // VAD unavailable; user can still click Stop manually
        }
      }
    } catch (err) {
      setMicError(describeMicError(err));
      setIsRecording(false);
      setVoiceStatus(null);
      stopMicResources();
    }
  };

  startVoiceRef.current = async () => {
    if (!isRecordingRef.current && !isTranscribingRef.current && !askingRef.current) {
      await handleToggleVoiceInput();
    }
  };

  const toggleContinuousTalk = useCallback(() => {
    const next = !continuousRef.current;
    continuousRef.current = next;
    silentRoundsRef.current = 0;
    setContinuousMode(next);
    if (next) {
      setAutoSpeak(true);
      setVoiceStatus("Live Talk started — speak naturally, AI will auto-reply and keep listening.");
      if (!isRecording && !isTranscribing && !asking) {
        void handleToggleVoiceInput();
      }
    } else {
      stopAudioPlayback();
      if (isRecording) {
        void handleToggleVoiceInput();
      }
      setVoiceStatus("Live Talk ended.");
    }
  }, [asking, isRecording, isTranscribing, stopAudioPlayback]);

  // In-browser shortcuts: Ctrl+Alt+C toggles Live Talk; Ctrl+Alt toggles Voice Input.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.altKey && (e.key === "c" || e.key === "C")) {
        e.preventDefault();
        toggleContinuousTalk();
      } else if (
        e.ctrlKey &&
        e.altKey &&
        !e.shiftKey &&
        !e.metaKey &&
        (e.key === "Alt" || e.key === "Control") &&
        !e.repeat
      ) {
        void handleToggleVoiceInput();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleContinuousTalk]);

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
                      {msg.toolsUsed && msg.toolsUsed.length > 0 && (
                        <div className="mt-1.5 text-[11px] text-muted">
                          Tools used: {Array.from(new Set(msg.toolsUsed)).join(", ")}
                        </div>
                      )}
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
                  data-testid="assistant-mic-btn"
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
                <Button
                  size="sm"
                  variant={continuousMode ? "danger" : "secondary"}
                  onClick={toggleContinuousTalk}
                  title="Hands-free continuous voice conversation (Ctrl+Alt+C in browser)"
                >
                  {continuousMode ? "End Live Talk" : "Live Talk (Hands-Free)"}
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

          <CustomAiProvidersCard />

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
