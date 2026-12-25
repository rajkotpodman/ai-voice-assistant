import React, { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { isRealTauri } from "@/lib/runtime";
import {
  loadAvatarPrefs,
  saveAvatarPrefs,
  subscribeAvatarMessages,
  type AvatarGender,
  type AvatarLiveState,
  type ChromaKeyMode,
} from "@/lib/avatarState";
import "./AvatarOverlay.css";

export interface AvatarOverlayProps {
  /** True when mounted in the dedicated Tauri `avatar.html` transparent window. */
  standalone?: boolean;
  /** Callback invoked by "Restore App" when running inside browser preview. */
  onRestore?: () => void;
  /** Initial width for floating browser-preview mode (preserves video aspect ratio). */
  initialWidth?: number;
}

interface AvatarAssetAvailability {
  femaleIdle: boolean;
  maleIdle: boolean;
  femaleTalking: boolean;
  maleTalking: boolean;
}

const DEFAULT_ASPECT = 280 / 480; // ~9:16 portrait default
const MIN_WIDTH = 160;
const MAX_WIDTH = 520;
const MAX_CANVAS_HEIGHT = 560; // caps pixel loop cost for 8GB RAM PCs

const STATUS_LABELS: Record<AvatarLiveState, string> = {
  idle: "Idle",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
  USER_CONTROL: "USER_CONTROL",
};

function mapTauriAssistantState(raw: string): AvatarLiveState {
  const s = raw.toLowerCase();
  if (s.includes("speak")) return "speaking";
  if (s.includes("listen") || s.includes("record") || s.includes("wake")) return "listening";
  if (s.includes("think") || s.includes("process") || s.includes("transcrib")) return "thinking";
  if (s.includes("user_control")) return "USER_CONTROL";
  return "idle";
}

/**
 * Applies fast real-time chroma-key removal + spill suppression directly on ImageData.
 * Tuned for green-screen studio footage (default) and optional white screen.
 */
function applyChromaKey(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  keyMode: ChromaKeyMode,
  threshold: number,
): void {
  if (keyMode === "none") return;

  const len = data.length;
  if (keyMode === "green") {
    const lowDiff = threshold * 115; // soft feather start
    const highDiff = lowDiff + 38;   // full transparency cutoff
    const span = Math.max(1, highDiff - lowDiff);
    const wmX = Math.floor(width * 0.80);
    const wmY = Math.floor(height * 0.84);

    for (let i = 0; i < len; i += 4) {
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      const maxRB = r > b ? r : b;
      const greenExcess = g - maxRB;

      if (greenExcess >= highDiff && g > 70) {
        data[i + 3] = 0;
        continue;
      }

      // Suppress the subtle light greenish-gray sparkle badge in the far bottom-right
      // green-screen corner (well away from the person silhouette).
      const px = (i >> 2) % width;
      const py = Math.floor((i >> 2) / width);
      if (px >= wmX && py >= wmY && g >= r - 4 && g >= b - 4 && g > 125) {
        data[i + 3] = 0;
        continue;
      }

      if (greenExcess > lowDiff && g > 55) {
        const t = (greenExcess - lowDiff) / span;
        data[i + 3] = Math.round(255 * (1 - t));
        // Spill suppression: pull excess green back toward neutral luminance
        const avgRB = (r + b) * 0.5;
        if (g > avgRB) {
          data[i + 1] = Math.round(avgRB * 0.92 + g * 0.08);
        }
      } else if (greenExcess > 6 && g > 85) {
        // Gentle edge spill suppression without cutting alpha
        const avgRB = (r + b) * 0.52;
        data[i + 1] = Math.round(Math.min(g, avgRB + (g - avgRB) * 0.35));
      }
    }
    return;
  }

  // White-screen chroma key fallback
  const whiteLow = Math.round(255 - threshold * 240);
  const whiteHigh = Math.min(255, whiteLow + 32);
  const wSpan = Math.max(1, whiteHigh - whiteLow);
  for (let i = 0; i < len; i += 4) {
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const sat = maxC - minC;
    if (sat < 36 && minC >= whiteHigh) {
      data[i + 3] = 0;
    } else if (sat < 42 && minC > whiteLow) {
      const t = (minC - whiteLow) / wSpan;
      data[i + 3] = Math.round(255 * (1 - t));
    }
  }
}

export const AvatarOverlay: React.FC<AvatarOverlayProps> = ({
  standalone = false,
  onRestore,
  initialWidth = 260,
}) => {
  const realTauri = isRealTauri();
  const initialPrefs = loadAvatarPrefs();

  const [gender, setGender] = useState<AvatarGender>(initialPrefs.gender);
  const [keyMode, setKeyMode] = useState<ChromaKeyMode>(initialPrefs.keyMode);
  const [threshold, setThreshold] = useState<number>(initialPrefs.threshold);
  const [liveState, setLiveState] = useState<AvatarLiveState>("idle");
  const [halted, setHalted] = useState(false);
  const [aspect, setAspect] = useState<number>(DEFAULT_ASPECT);
  const [assets, setAssets] = useState<AvatarAssetAvailability>({
    femaleIdle: true,
    maleIdle: true,
    femaleTalking: true,
    maleTalking: true,
  });

  // Floating browser-preview geometry
  const [floatWidth, setFloatWidth] = useState<number>(initialWidth);
  const [floatPos, setFloatPos] = useState<{ x: number; y: number }>(() => {
    if (typeof window === "undefined") return { x: 24, y: 24 };
    const h = Math.round(initialWidth / DEFAULT_ASPECT);
    return {
      x: Math.max(12, window.innerWidth - initialWidth - 24),
      y: Math.max(12, window.innerHeight - h - 24),
    };
  });

  const idleVideoRef = useRef<HTMLVideoElement | null>(null);
  const idleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const talkVideoRef = useRef<HTMLVideoElement | null>(null);
  const talkCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragStateRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const resizeStateRef = useRef<{
    startX: number;
    startY: number;
    origW: number;
  } | null>(null);
  const keyModeRef = useRef(keyMode);
  const thresholdRef = useRef(threshold);
  keyModeRef.current = keyMode;
  thresholdRef.current = threshold;

  const hasTalkingLoop =
    gender === "female" ? assets.femaleTalking : assets.maleTalking;
  const idleSrc = `/avatars/${gender}_idle.mp4`;
  const talkSrc = `/avatars/${gender}_talking.mp4`;
  const showTalking = liveState === "speaking" && hasTalkingLoop;
  const showTalkingRef = useRef(showTalking);
  showTalkingRef.current = showTalking;

  // Safely check optional talking loops via Express API (avoids 404 console errors)
  useEffect(() => {
    if (realTauri) return;
    let active = true;
    fetch("/api/avatars/status")
      .then((r) => (r.ok ? (r.json() as Promise<AvatarAssetAvailability>) : null))
      .then((info) => {
        if (active && info) setAssets(info);
      })
      .catch(() => {
        // Ignore outside Express server
      });
    return () => {
      active = false;
    };
  }, [realTauri]);

  // Sync preferences and live state via BroadcastChannel (browser preview & multi-window)
  useEffect(() => {
    const unsubscribe = subscribeAvatarMessages((msg) => {
      if (msg.type === "avatar_state" && msg.state) {
        setLiveState(msg.state);
      } else if (msg.type === "avatar_prefs" && msg.prefs) {
        if (msg.prefs.gender === "female" || msg.prefs.gender === "male") {
          setGender(msg.prefs.gender);
        }
        if (
          msg.prefs.keyMode === "green" ||
          msg.prefs.keyMode === "white" ||
          msg.prefs.keyMode === "none"
        ) {
          setKeyMode(msg.prefs.keyMode);
        }
        if (typeof msg.prefs.threshold === "number") {
          setThreshold(msg.prefs.threshold);
        }
      }
    });
    return unsubscribe;
  }, []);

  // Sync live assistant state, kill switch, and takeover status in Tauri 2 desktop
  useEffect(() => {
    if (!realTauri) return;
    let mounted = true;
    const unlisteners: Array<() => void> = [];

    invoke<boolean>("pc_robot_kill_switch_status")
      .then((h) => {
        if (mounted) setHalted(Boolean(h));
      })
      .catch(() => {});

    void listen<{ state?: string }>("assistant-state", (e) => {
      if (mounted && e.payload?.state) {
        setLiveState(mapTauriAssistantState(String(e.payload.state)));
      }
    }).then((u) => unlisteners.push(u));

    void listen<string>("pc-robot-avatar-state", (e) => {
      if (mounted && e.payload) {
        setLiveState(mapTauriAssistantState(String(e.payload)));
      }
    }).then((u) => unlisteners.push(u));

    let ws: WebSocket | null = null;
    try {
      ws = new WebSocket("ws://127.0.0.1:8765");
      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data) as Record<string, unknown>;
          if (data.type === "avatar_state" && typeof data.state === "string") {
            setLiveState(mapTauriAssistantState(data.state));
          } else if (data.type === "takeover_status" && data.state === "USER_CONTROL") {
            setLiveState("USER_CONTROL");
          } else if (data.type === "status_badge") {
            if (data.avatar_state && typeof data.avatar_state === "string") {
              setLiveState(mapTauriAssistantState(data.avatar_state));
            }
          }
        } catch {
          // ignore malformed event
        }
      };
      ws.onerror = () => {
        // silent fallback if ai-brain WS isn't started yet
      };
    } catch {
      // silent fallback
    }

    return () => {
      mounted = false;
      unlisteners.forEach((u) => u());
      ws?.close();
    };
  }, [realTauri]);

  // Low-CPU dual-canvas chroma-key pump for smooth flicker-free idle <-> talking cross-fade.
  // Only the active loop runs at steady state; both overlap briefly during the 280ms transition.
  useEffect(() => {
    const idleVideo = idleVideoRef.current;
    const idleCanvas = idleCanvasRef.current;
    if (!idleVideo || !idleCanvas) return;
    const idleCtx = idleCanvas.getContext("2d", { willReadFrequently: true });
    if (!idleCtx) return;

    const talkVideo = hasTalkingLoop ? talkVideoRef.current : null;
    const talkCanvas = hasTalkingLoop ? talkCanvasRef.current : null;
    const talkCtx = talkCanvas
      ? talkCanvas.getContext("2d", { willReadFrequently: true })
      : null;

    let cancelled = false;
    let rafIdle = 0;
    let rvfcIdle = 0;
    let rafTalk = 0;
    let rvfcTalk = 0;
    let lastIdleMs = 0;
    let lastTalkMs = 0;

    type VideoWithRvfc = HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };

    const drawKeyedFrame = (
      video: HTMLVideoElement,
      canvas: HTMLCanvasElement,
      ctx: CanvasRenderingContext2D,
    ) => {
      if (cancelled || document.hidden || video.readyState < 2) return;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!vw || !vh) return;
      const scale = vh > MAX_CANVAS_HEIGHT ? MAX_CANVAS_HEIGHT / vh : 1;
      const cw = Math.max(1, Math.round(vw * scale));
      const ch = Math.max(1, Math.round(vh * scale));
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }
      ctx.drawImage(video, 0, 0, cw, ch);
      if (keyModeRef.current !== "none") {
        const frame = ctx.getImageData(0, 0, cw, ch);
        applyChromaKey(
          frame.data,
          cw,
          ch,
          keyModeRef.current,
          thresholdRef.current,
        );
        ctx.putImageData(frame, 0, 0);
      }
    };

    const pump = (
      video: HTMLVideoElement,
      canvas: HTMLCanvasElement,
      ctx: CanvasRenderingContext2D,
      isTalk: boolean,
    ) => {
      if (cancelled || document.hidden) return;
      const v = video as VideoWithRvfc;
      const onFrame = () => {
        if (cancelled || document.hidden) return;
        drawKeyedFrame(video, canvas, ctx);
        pump(video, canvas, ctx, isTalk);
      };
      if (typeof v.requestVideoFrameCallback === "function") {
        const id = v.requestVideoFrameCallback(onFrame);
        if (isTalk) rvfcTalk = id;
        else rvfcIdle = id;
      } else {
        const id = window.requestAnimationFrame((now) => {
          const last = isTalk ? lastTalkMs : lastIdleMs;
          if (now - last >= 32) {
            if (isTalk) lastTalkMs = now;
            else lastIdleMs = now;
            drawKeyedFrame(video, canvas, ctx);
          }
          pump(video, canvas, ctx, isTalk);
        });
        if (isTalk) rafTalk = id;
        else rafIdle = id;
      }
    };

    const handleIdleMeta = () => {
      if (idleVideo.videoWidth && idleVideo.videoHeight) {
        setAspect(idleVideo.videoWidth / idleVideo.videoHeight);
      }
      drawKeyedFrame(idleVideo, idleCanvas, idleCtx);
    };

    const handleTalkMeta = () => {
      if (talkVideo && talkCanvas && talkCtx) {
        drawKeyedFrame(talkVideo, talkCanvas, talkCtx);
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        idleVideo.pause();
        talkVideo?.pause();
      } else {
        if (showTalkingRef.current && talkVideo && talkCanvas && talkCtx) {
          void talkVideo.play().catch(() => {});
          drawKeyedFrame(talkVideo, talkCanvas, talkCtx);
          pump(talkVideo, talkCanvas, talkCtx, true);
        } else {
          void idleVideo.play().catch(() => {});
          drawKeyedFrame(idleVideo, idleCanvas, idleCtx);
          pump(idleVideo, idleCanvas, idleCtx, false);
        }
      }
    };

    idleVideo.addEventListener("loadedmetadata", handleIdleMeta);
    talkVideo?.addEventListener("loadedmetadata", handleTalkMeta);
    document.addEventListener("visibilitychange", handleVisibility);

    void idleVideo.play().catch(() => {});
    pump(idleVideo, idleCanvas, idleCtx, false);
    if (talkVideo && talkCanvas && talkCtx) {
      // Pre-render the first talking frame once, then start/pump smoothly during speaking state.
      void talkVideo.play().then(() => {
        if (!cancelled && !showTalkingRef.current) {
          drawKeyedFrame(talkVideo, talkCanvas, talkCtx);
          talkVideo.pause();
        }
      }).catch(() => {});
      pump(talkVideo, talkCanvas, talkCtx, true);
    }

    return () => {
      cancelled = true;
      idleVideo.removeEventListener("loadedmetadata", handleIdleMeta);
      talkVideo?.removeEventListener("loadedmetadata", handleTalkMeta);
      document.removeEventListener("visibilitychange", handleVisibility);
      if (rafIdle) window.cancelAnimationFrame(rafIdle);
      if (rafTalk) window.cancelAnimationFrame(rafTalk);
      const iv = idleVideo as VideoWithRvfc;
      if (rvfcIdle && typeof iv.cancelVideoFrameCallback === "function") {
        iv.cancelVideoFrameCallback(rvfcIdle);
      }
      if (talkVideo) {
        const tv = talkVideo as VideoWithRvfc;
        if (rvfcTalk && typeof tv.cancelVideoFrameCallback === "function") {
          tv.cancelVideoFrameCallback(rvfcTalk);
        }
      }
    };
  }, [idleSrc, talkSrc, hasTalkingLoop]);

  // Play/pause inactive loop just after the 280ms cross-fade to keep CPU low on 8GB RAM PCs.
  useEffect(() => {
    const idleVideo = idleVideoRef.current;
    const talkVideo = hasTalkingLoop ? talkVideoRef.current : null;
    if (!idleVideo || document.hidden) return;

    if (showTalking && talkVideo) {
      void talkVideo.play().catch(() => {});
      const timer = window.setTimeout(() => {
        if (showTalkingRef.current) {
          idleVideo.pause();
        }
      }, 320);
      return () => window.clearTimeout(timer);
    }

    void idleVideo.play().catch(() => {});
    if (talkVideo) {
      const timer = window.setTimeout(() => {
        if (!showTalkingRef.current) {
          talkVideo.pause();
        }
      }, 320);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [showTalking, hasTalkingLoop]);

  const handleSelectGender = (next: AvatarGender) => {
    setGender(next);
    saveAvatarPrefs({ gender: next });
  };

  const handleSelectKeyMode = (next: ChromaKeyMode) => {
    setKeyMode(next);
    saveAvatarPrefs({ keyMode: next });
  };

  const handleThresholdChange = (val: number) => {
    setThreshold(val);
    saveAvatarPrefs({ threshold: val });
  };

  const handleKillSwitch = async () => {
    const next = !halted;
    setHalted(next);
    if (realTauri) {
      await invoke(
        next ? "pc_robot_trigger_kill_switch" : "pc_robot_reset_kill_switch",
      ).catch(() => {});
    }
    setLiveState(next ? "USER_CONTROL" : "idle");
  };

  const handleRestoreApp = async () => {
    if (realTauri) {
      await invoke("pc_robot_restore_main_window").catch(async () => {
        await invoke("show_main_window_command").catch(() => {});
      });
      return;
    }
    onRestore?.();
  };

  // Dragging (Tauri native window drag vs browser floating pointer drag)
  const handleStagePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest("button, input, .avatar-resize-grip")) {
        return;
      }
      if (standalone && realTauri) {
        void getCurrentWindow()
          .startDragging()
          .catch(() => {});
        return;
      }
      if (!standalone) {
        dragStateRef.current = {
          startX: e.clientX,
          startY: e.clientY,
          origX: floatPos.x,
          origY: floatPos.y,
        };
        e.currentTarget.setPointerCapture(e.pointerId);
      }
    },
    [floatPos.x, floatPos.y, realTauri, standalone],
  );

  const handleStagePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (resizeStateRef.current) return;
      const ds = dragStateRef.current;
      if (!ds || standalone) return;
      const dx = e.clientX - ds.startX;
      const dy = e.clientY - ds.startY;
      const height = Math.round(floatWidth / aspect);
      const nx = Math.max(8, Math.min(window.innerWidth - floatWidth - 8, ds.origX + dx));
      const ny = Math.max(8, Math.min(window.innerHeight - height - 8, ds.origY + dy));
      setFloatPos({ x: nx, y: ny });
    },
    [aspect, floatWidth, standalone],
  );

  const handleStagePointerUp = useCallback(() => {
    dragStateRef.current = null;
  }, []);

  // Resize helper (preserves exact aspect ratio)
  const resizeToWidth = useCallback(
    (nextWidth: number) => {
      const clampedW = Math.round(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, nextWidth)));
      const clampedH = Math.round(clampedW / aspect);
      if (standalone && realTauri) {
        void getCurrentWindow()
          .setSize(new LogicalSize(clampedW, clampedH))
          .catch(() => {});
      } else {
        setFloatWidth(clampedW);
        setFloatPos((prev) => ({
          x: Math.max(8, Math.min(window.innerWidth - clampedW - 8, prev.x)),
          y: Math.max(8, Math.min(window.innerHeight - clampedH - 8, prev.y)),
        }));
      }
    },
    [aspect, realTauri, standalone],
  );

  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 18 : -18;
      if (standalone && realTauri) {
        void getCurrentWindow()
          .innerSize()
          .then((sz) => {
            const scale = window.devicePixelRatio || 1;
            const curW = sz.width / scale;
            resizeToWidth(curW + delta);
          })
          .catch(() => {});
      } else {
        resizeToWidth(floatWidth + delta);
      }
    },
    [floatWidth, realTauri, resizeToWidth, standalone],
  );

  const handleGripPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const startW = standalone && realTauri ? window.innerWidth : floatWidth;
    resizeStateRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origW: startW,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleGripPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rs = resizeStateRef.current;
    if (!rs) return;
    const dx = e.clientX - rs.startX;
    const dy = (e.clientY - rs.startY) * aspect;
    resizeToWidth(rs.origW + (dx + dy) * 0.5);
  };

  const handleGripPointerUp = () => {
    resizeStateRef.current = null;
  };

  const floatHeight = Math.round(floatWidth / aspect);

  return (
    <div
      className={standalone ? "avatar-root-standalone" : "avatar-root-floating"}
      style={
        standalone
          ? undefined
          : {
              left: `${floatPos.x}px`,
              top: `${floatPos.y}px`,
              width: `${floatWidth}px`,
              height: `${floatHeight}px`,
            }
      }
      onWheel={handleWheel}
      data-testid="avatar-overlay"
    >
      {/* Hidden muted looping HTML5 video sources (idle + optional talking) */}
      <video
        ref={idleVideoRef}
        key={idleSrc}
        src={idleSrc}
        className="avatar-video-hidden"
        autoPlay
        loop
        muted
        playsInline
        preload="auto"
      />
      {hasTalkingLoop && (
        <video
          ref={talkVideoRef}
          key={talkSrc}
          src={talkSrc}
          className="avatar-video-hidden"
          loop
          muted
          playsInline
          preload="auto"
        />
      )}

      {/* Dual transparent chroma-keyed canvases with smooth 280ms cross-fade */}
      <div
        className={`avatar-stage state-${liveState} ${showTalking ? "has-talking-video" : ""}`}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        title="Drag to move · Scroll or drag corner to resize · Hover for controls"
      >
        <div className={`avatar-glow-ring ${liveState}`} />
        <canvas
          ref={idleCanvasRef}
          className={`avatar-canvas avatar-layer ${!showTalking ? "visible" : ""}`}
        />
        {hasTalkingLoop && (
          <canvas
            ref={talkCanvasRef}
            className={`avatar-canvas avatar-layer ${showTalking ? "visible" : ""}`}
          />
        )}
      </div>

      {/* Hover-only minimal control pill */}
      <div className="avatar-pill-wrap">
        <div className="avatar-pill">
          <div className="avatar-pill-row">
            <span className={`avatar-status-badge ${liveState}`}>
              <span className="avatar-status-dot" />
              {STATUS_LABELS[liveState]}
            </span>
            <button
              type="button"
              className={`avatar-chip ${gender === "female" ? "active" : ""}`}
              onClick={() => handleSelectGender("female")}
            >
              Female
            </button>
            <button
              type="button"
              className={`avatar-chip ${gender === "male" ? "active" : ""}`}
              onClick={() => handleSelectGender("male")}
            >
              Male
            </button>
          </div>
          <div className="avatar-pill-row">
            {(["green", "white", "none"] as ChromaKeyMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`avatar-chip ${keyMode === mode ? "active" : ""}`}
                onClick={() => handleSelectKeyMode(mode)}
                title={`Chroma key: ${mode}`}
              >
                {mode === "green" ? "Green" : mode === "white" ? "White" : "None"}
              </button>
            ))}
            {keyMode !== "none" && (
              <input
                type="range"
                min={0.06}
                max={0.4}
                step={0.02}
                value={threshold}
                onChange={(e) => handleThresholdChange(Number(e.target.value))}
                className="avatar-threshold-slider"
                title="Key threshold"
                aria-label="Chroma key threshold"
              />
            )}
          </div>
          <div className="avatar-pill-row">
            <button
              type="button"
              className={`avatar-chip danger ${halted ? "halted" : ""}`}
              onClick={() => void handleKillSwitch()}
              title="Kill Switch (Ctrl+Shift+X)"
            >
              {halted ? "Resume AI" : "Stop · Ctrl+Shift+X"}
            </button>
            <button
              type="button"
              className="avatar-chip restore"
              onClick={() => void handleRestoreApp()}
            >
              Restore App
            </button>
          </div>
        </div>
      </div>

      {/* Aspect-ratio locked corner resize grip */}
      <div
        className="avatar-resize-grip"
        onPointerDown={handleGripPointerDown}
        onPointerMove={handleGripPointerMove}
        onPointerUp={handleGripPointerUp}
        onPointerCancel={handleGripPointerUp}
        title="Drag to resize"
      >
        ⤢
      </div>
    </div>
  );
};

export default AvatarOverlay;
