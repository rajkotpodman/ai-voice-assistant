import React, { useEffect, useState } from "react";

export interface TakeoverSnapshot {
  state: "IDLE" | "COUNTDOWN" | "AI_ACTIVE" | "USER_CONTROL";
  halo_visible: boolean;
  countdown_remaining_ms: number;
  current_action: string | null;
  last_reason: string;
  override_count: number;
}

interface AmberTakeoverHaloProps {
  status: TakeoverSnapshot;
  onUserOverride: (reason: string) => void;
  onReset: () => void;
}

/**
 * Full-screen Amber Takeover Halo (inspired by CursorTouch/Windows-MCP).
 * Glows the viewport edges amber whenever the AI controls mouse/keyboard,
 * with a live 3-second countdown. Grabbing the mouse or tapping any key
 * immediately yields control back (USER_CONTROL).
 */
export const AmberTakeoverHalo: React.FC<AmberTakeoverHaloProps> = ({
  status,
  onUserOverride,
  onReset,
}) => {
  const [remainingMs, setRemainingMs] = useState(status.countdown_remaining_ms);

  useEffect(() => {
    setRemainingMs(status.countdown_remaining_ms);
    if (status.state !== "COUNTDOWN") return;
    const endAt = Date.now() + status.countdown_remaining_ms;
    const timer = window.setInterval(() => {
      setRemainingMs(Math.max(0, endAt - Date.now()));
    }, 100);
    return () => window.clearInterval(timer);
  }, [status.state, status.countdown_remaining_ms]);

  useEffect(() => {
    if (status.state !== "COUNTDOWN" && status.state !== "AI_ACTIVE") return;
    const startGrace = Date.now() + 260;

    const triggerMove = (ev: MouseEvent) => {
      if (Date.now() < startGrace) return;
      if (Math.abs(ev.movementX) > 4 || Math.abs(ev.movementY) > 4) {
        onUserOverride("Physical mouse movement detected");
      }
    };
    const triggerKey = () => {
      if (Date.now() < startGrace) return;
      onUserOverride("Physical key press detected");
    };

    window.addEventListener("mousemove", triggerMove);
    window.addEventListener("keydown", triggerKey);
    return () => {
      window.removeEventListener("mousemove", triggerMove);
      window.removeEventListener("keydown", triggerKey);
    };
  }, [status.state, onUserOverride]);

  if (!status.halo_visible && status.state !== "USER_CONTROL") return null;

  const secs = Math.max(0, Math.ceil(remainingMs / 1000));

  return (
    <>
      {status.halo_visible && (
        <div
          aria-live="assertive"
          style={{
            position: "fixed",
            inset: 0,
            pointerEvents: "none",
            zIndex: 9999,
            border: "5px solid rgba(245, 158, 11, 0.9)",
            boxShadow:
              "inset 0 0 28px rgba(245, 158, 11, 0.65), inset 0 0 64px rgba(245, 158, 11, 0.25)",
          }}
        >
          <div
            style={{
              position: "fixed",
              top: "14px",
              left: "50%",
              transform: "translateX(-50%)",
              background: "rgba(15, 23, 42, 0.94)",
              color: "#fbbf24",
              border: "1px solid rgba(245, 158, 11, 0.75)",
              borderRadius: "999px",
              padding: "7px 16px",
              fontSize: "12px",
              fontWeight: 700,
              boxShadow: "0 8px 28px rgba(0,0,0,0.45)",
              whiteSpace: "nowrap",
            }}
          >
            {status.state === "COUNTDOWN"
              ? `AI Taking Control in ${secs}s — Move mouse or press any key to pause`
              : `AI Controlling PC · ${status.current_action ?? "Action"} — Move mouse or press any key for USER_CONTROL`}
          </div>
        </div>
      )}

      {status.state === "USER_CONTROL" && (
        <div
          style={{
            position: "fixed",
            bottom: "18px",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 9999,
            display: "flex",
            alignItems: "center",
            gap: "10px",
            background: "rgba(15, 23, 42, 0.95)",
            color: "#34d399",
            border: "1px solid rgba(52, 211, 153, 0.55)",
            borderRadius: "999px",
            padding: "8px 16px",
            fontSize: "12px",
            fontWeight: 700,
            boxShadow: "0 10px 30px rgba(0,0,0,0.5)",
          }}
        >
          <span>USER_CONTROL — AI paused ({status.last_reason.replace(/^USER_CONTROL:\s*/i, "")})</span>
          <button
            type="button"
            onClick={onReset}
            style={{
              background: "#10b981",
              color: "#022c22",
              border: "none",
              borderRadius: "999px",
              padding: "3px 10px",
              fontSize: "11px",
              fontWeight: 800,
              cursor: "pointer",
            }}
          >
            Allow AI
          </button>
        </div>
      )}
    </>
  );
};
