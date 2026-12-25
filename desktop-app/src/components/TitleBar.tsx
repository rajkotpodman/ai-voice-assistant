import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { platform } from "@tauri-apps/plugin-os";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Square, X } from "lucide-react";
import { toast } from "sonner";
import { isRealTauri } from "@/lib/runtime";
import { useSafeWindowDrag } from "@/lib/useSafeWindowDrag";
import Wordmark from "./Wordmark";

export interface TitleBarProps {
  /** Optional browser-preview handlers when running outside Tauri 2. */
  onPreviewMinimize?: () => void;
  onPreviewToggleMaximize?: () => void;
  onPreviewClose?: () => void;
  previewMaximized?: boolean;
}

/**
 * Custom window title bar.
 *
 * Inside Tauri 2 on Windows/Linux, native chrome is disabled and this bar
 * carries the brand, drag region, and window controls (`minimize`,
 * `toggleMaximize`, `close`). The drag region is strictly scoped to the
 * brand/spacer area so it can never intercept clicks on `-`, `□`, or `X`.
 *
 * Inside browser preview, clicks trigger clean collapsed/maximized/tray-hidden
 * states and toasts instead of throwing Tauri IPC errors.
 */
export const TitleBar: React.FC<TitleBarProps> = ({
  onPreviewMinimize,
  onPreviewToggleMaximize,
  onPreviewClose,
  previewMaximized,
}) => {
  const { t } = useTranslation();
  const realTauri = isRealTauri();
  let isMac = false;
  try {
    isMac = platform() === "macos";
  } catch {
    isMac = false;
  }

  useSafeWindowDrag({ systemMove: true, maximizeOnDoubleClick: isMac });

  const appWindow = React.useMemo(
    () => (realTauri ? getCurrentWindow() : null),
    [realTauri],
  );
  const [nativeMaximized, setNativeMaximized] = useState(false);
  const isMaximized = realTauri
    ? nativeMaximized
    : Boolean(previewMaximized);

  useEffect(() => {
    if (!appWindow || isMac) return;

    let active = true;
    const refreshMaximizedState = () => {
      void appWindow
        .isMaximized()
        .then((maximized) => {
          if (active) setNativeMaximized(maximized);
        })
        .catch((e) => console.warn("Failed to read window state:", e));
    };

    refreshMaximizedState();
    const unlisten = appWindow.onResized(refreshMaximizedState);

    return () => {
      active = false;
      void unlisten
        .then((stop) => stop())
        .catch(() => {
          // ignore cleanup failure on teardown
        });
    };
  }, [appWindow, isMac]);

  const handleMinimize = async () => {
    if (!realTauri || !appWindow) {
      if (onPreviewMinimize) {
        onPreviewMinimize();
      } else {
        toast.info(t("window.minimize"));
      }
      return;
    }
    try {
      await invoke("pc_robot_minimize_to_avatar");
      return;
    } catch {
      // Fallback to native minimize if avatar window is unavailable
    }
    try {
      await appWindow.minimize();
    } catch (e) {
      console.warn("Failed to minimize window:", e);
      toast.error("Could not minimize window.");
    }
  };

  const handleToggleMaximize = async () => {
    if (!realTauri || !appWindow) {
      if (onPreviewToggleMaximize) {
        onPreviewToggleMaximize();
      } else {
        toast.info(isMaximized ? t("window.restore") : t("window.maximize"));
      }
      return;
    }
    try {
      await appWindow.toggleMaximize();
      setNativeMaximized(await appWindow.isMaximized());
    } catch (e) {
      console.warn("Failed to toggle maximize window:", e);
      toast.error("Could not resize window.");
    }
  };

  const handleTitleBarDoubleClick = (event: React.MouseEvent) => {
    if (isMac || (event.target as HTMLElement).closest("button")) return;
    void handleToggleMaximize();
  };

  const handleClose = async () => {
    if (!realTauri || !appWindow) {
      if (onPreviewClose) {
        onPreviewClose();
      } else {
        toast.info(t("window.close"));
      }
      return;
    }
    try {
      await appWindow.close();
    } catch (e) {
      console.warn("Failed to close window:", e);
      toast.error("Could not close window.");
    }
  };

  return (
    <div
      className={`relative z-20 flex items-center justify-between h-11 shrink-0 bg-canvas-soft ${
        isMac ? "pl-[78px] pr-3" : "ps-3.5 pe-2"
      }`}
    >
      {/* Drag region is strictly confined to the left brand/spacer area. */}
      <div
        data-tauri-drag-region={realTauri ? "" : undefined}
        onDoubleClick={handleTitleBarDoubleClick}
        className="flex flex-1 min-w-0 h-full items-center select-none"
      >
        <div className="flex items-center pointer-events-none select-none">
          <Wordmark className="text-base" />
        </div>
      </div>

      {/* Window controls sit outside the drag region so clicks always register. */}
      {!isMac && (
        <div
          data-tauri-drag-region="false"
          className="relative z-40 flex shrink-0 items-center gap-0.5 pointer-events-auto"
        >
          <button
            type="button"
            aria-label={t("window.minimize")}
            title={t("window.minimize")}
            onClick={() => void handleMinimize()}
            className="flex items-center justify-center h-8 w-9 rounded-md text-muted hover:text-ink hover:bg-ink/8 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 transition-colors cursor-pointer"
          >
            <Minus width={16} height={16} />
          </button>
          <button
            type="button"
            aria-label={t(isMaximized ? "window.restore" : "window.maximize")}
            title={t(isMaximized ? "window.restore" : "window.maximize")}
            onClick={() => void handleToggleMaximize()}
            className="flex items-center justify-center h-8 w-9 rounded-md text-muted hover:text-ink hover:bg-ink/8 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 transition-colors cursor-pointer"
          >
            {isMaximized ? (
              <Copy width={13} height={13} />
            ) : (
              <Square width={13} height={13} />
            )}
          </button>
          <button
            type="button"
            aria-label={t("window.close")}
            title={t("window.close")}
            onClick={() => void handleClose()}
            className="flex items-center justify-center h-8 w-9 rounded-md text-muted hover:text-white hover:bg-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error/70 transition-colors cursor-pointer"
          >
            <X width={16} height={16} />
          </button>
        </div>
      )}
    </div>
  );
};

export default TitleBar;
