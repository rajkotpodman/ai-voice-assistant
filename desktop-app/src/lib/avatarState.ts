export type AvatarGender = "female" | "male";
export type ChromaKeyMode = "green" | "white" | "none";
export type AvatarLiveState =
  | "idle"
  | "listening"
  | "thinking"
  | "speaking"
  | "USER_CONTROL";

export interface AvatarPrefs {
  gender: AvatarGender;
  keyMode: ChromaKeyMode;
  threshold: number;
}

export interface AvatarStateMessage {
  type: "avatar_state" | "avatar_prefs";
  state?: AvatarLiveState;
  detail?: string;
  prefs?: Partial<AvatarPrefs>;
  ts: number;
}

const CHANNEL_NAME = "speakoflow-avatar-state";
const PREFS_KEY = "speakoflow_avatar_prefs_v1";

const DEFAULT_PREFS: AvatarPrefs = {
  gender: "female",
  keyMode: "green",
  threshold: 0.16,
};

function getChannel(): BroadcastChannel | null {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") {
    return null;
  }
  try {
    return new BroadcastChannel(CHANNEL_NAME);
  } catch {
    return null;
  }
}

export function loadAvatarPrefs(): AvatarPrefs {
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<AvatarPrefs>;
    return {
      gender: parsed.gender === "male" ? "male" : "female",
      keyMode:
        parsed.keyMode === "white" || parsed.keyMode === "none"
          ? parsed.keyMode
          : "green",
      threshold:
        typeof parsed.threshold === "number" &&
        Number.isFinite(parsed.threshold)
          ? Math.max(0.06, Math.min(0.45, parsed.threshold))
          : DEFAULT_PREFS.threshold,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function saveAvatarPrefs(patch: Partial<AvatarPrefs>): AvatarPrefs {
  const next: AvatarPrefs = { ...loadAvatarPrefs(), ...patch };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  }
  const ch = getChannel();
  if (ch) {
    try {
      ch.postMessage({
        type: "avatar_prefs",
        prefs: next,
        ts: Date.now(),
      } satisfies AvatarStateMessage);
    } finally {
      ch.close();
    }
  }
  return next;
}

export function publishAvatarState(
  state: AvatarLiveState,
  detail?: string,
): void {
  const ch = getChannel();
  if (ch) {
    try {
      ch.postMessage({
        type: "avatar_state",
        state,
        detail,
        ts: Date.now(),
      } satisfies AvatarStateMessage);
    } finally {
      ch.close();
    }
  }
}

export function subscribeAvatarMessages(
  handler: (msg: AvatarStateMessage) => void,
): () => void {
  const ch = getChannel();
  if (!ch) return () => {};
  const listener = (event: MessageEvent<AvatarStateMessage>) => {
    if (event.data && typeof event.data === "object") {
      handler(event.data);
    }
  };
  ch.addEventListener("message", listener);
  return () => {
    ch.removeEventListener("message", listener);
    ch.close();
  };
}
