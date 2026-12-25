// Must be first: installs the fake Tauri backend before any module touches it.
import { previewParams } from "./mockBackend";

import React, { useState } from "react";
import ReactDOM from "react-dom/client";
import { Toaster, toast } from "sonner";
import "@fontsource-variable/inter";
import "@fontsource/instrument-serif/400.css";
import "@fontsource/instrument-serif/400-italic.css";
import "../App.css";
import "../i18n";
import TitleBar from "@/components/TitleBar";
import { AvatarOverlay } from "@/components/AvatarOverlay";
import { MainShell } from "@/components/shell/MainShell";
import {
  INITIAL_NAVIGATION,
  type ModelSlot,
  type NavigationState,
  type PageId,
  type SettingsTab,
} from "@/components/shell/navigation";
import {
  AccessibilityOnboarding,
  SetupStep,
  WelcomeStep,
  TourStep,
  VoicePrefetch,
} from "@/components/onboarding";
import { applyThemePreference, type ThemePreference } from "@/lib/theme";
import { watchScreenScale } from "@/lib/screenScale";
import { useModelStore } from "@/stores/modelStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { suppressCaretBrowsing } from "@/lib/caretBrowsing";
import { suppressBrowserContextMenu } from "@/lib/contextMenu";
import { useUpdateStore } from "@/components/update-checker/updateStore";
import { useFeedbackDialog } from "@/components/feedback/feedbackStore";

suppressCaretBrowsing();
suppressBrowserContextMenu();

// Screenshots should not wait out the real 8-second first check.
if (previewParams.get("update") === "1") {
  void useUpdateStore.getState().check();
}
if (previewParams.get("feedback") === "1") {
  useFeedbackDialog.getState().show();
}

document.documentElement.dataset.platform = "windows";
applyThemePreference(
  (previewParams.get("theme") ?? "light") as ThemePreference,
);
watchScreenScale();
useModelStore.getState().initialize();
void useSettingsStore.getState().initialize();

const page = (previewParams.get("page") ?? "home") as PageId;
const initialNavigation: NavigationState = {
  ...INITIAL_NAVIGATION,
  page,
  modelSlot: (previewParams.get("tab") as ModelSlot | null) ?? "stt",
  settingsTab: (previewParams.get("settings") as SettingsTab | null) ?? null,
  history: previewParams.get("from")
    ? [{ page: previewParams.get("from") as PageId, modelSlot: null }]
    : [],
};

type FlowStep = "welcome" | "accessibility" | "setup" | "tour" | "done";

const OnboardingPreview: React.FC<{ from: FlowStep }> = ({ from }) => {
  const [step, setStep] = useState<FlowStep>(from);
  const [chooseModels, setChooseModels] = useState(false);
  if (step === "welcome") {
    return <WelcomeStep onContinue={() => setStep("setup")} />;
  }
  if (step === "accessibility") {
    return <AccessibilityOnboarding onComplete={() => setStep("setup")} />;
  }
  if (step === "setup") {
    return (
      <SetupStep
        onContinue={({ skippedModels }) => {
          setChooseModels(skippedModels);
          setStep("tour");
        }}
      />
    );
  }
  if (step === "tour") {
    return (
      <TourStep
        initialIndex={Number(previewParams.get("scene") ?? 0)}
        onDone={() => setStep("done")}
      />
    );
  }
  return (
    <MainShell
      initialNavigation={
        chooseModels
          ? { ...initialNavigation, page: "models", modelSlot: "stt" }
          : initialNavigation
      }
    />
  );
};

type PreviewWindowState = "open" | "minimized" | "closed";

const PreviewApp: React.FC<{ initialStep: FlowStep }> = ({ initialStep }) => {
  const [windowState, setWindowState] = useState<PreviewWindowState>("open");
  const [isMaximized, setIsMaximized] = useState(true);

  const handleMinimize = () => {
    setWindowState("minimized");
    toast.info("Window minimized (click Restore in the bottom bar).");
  };

  const handleToggleMaximize = () => {
    setIsMaximized((prev) => {
      const next = !prev;
      toast.info(next ? "Window maximized." : "Window restored.");
      return next;
    });
  };

  const handleClose = () => {
    setWindowState("closed");
    toast.info("Hidden to system tray (click Reopen to return).");
  };

  if (windowState === "closed") {
    return (
      <div className="flex h-screen items-center justify-center bg-canvas-soft p-6">
        <Toaster theme="system" />
        <div className="max-w-sm rounded-2xl border border-hairline bg-canvas p-6 text-center shadow-lg">
          <h2 className="text-base font-semibold text-ink">
            SpeakoFlow is running in the tray
          </h2>
          <p className="mt-2 text-sm text-muted">
            Browser preview simulated closing to the Windows system tray.
          </p>
          <button
            type="button"
            onClick={() => setWindowState("open")}
            className="mt-4 rounded-xl bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 cursor-pointer"
          >
            Reopen SpeakoFlow
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`flex h-screen cursor-default flex-col overflow-hidden select-none bg-canvas-soft ${
        isMaximized ? "" : "p-6"
      }`}
    >
      <Toaster theme="system" />
      <div
        className={`flex min-h-0 flex-1 flex-col overflow-hidden ${
          isMaximized
            ? ""
            : "mx-auto w-full max-w-5xl rounded-2xl border border-hairline shadow-xl"
        }`}
      >
        <TitleBar
          previewMaximized={isMaximized}
          onPreviewMinimize={handleMinimize}
          onPreviewToggleMaximize={handleToggleMaximize}
          onPreviewClose={handleClose}
        />
        {windowState === "minimized" ? (
          <div className="relative flex flex-1 flex-col items-center justify-center bg-canvas-soft p-6">
            <div className="max-w-xs rounded-2xl border border-hairline bg-canvas/80 px-5 py-4 text-center shadow-sm backdrop-blur">
              <p className="text-sm font-medium text-ink">
                Minimized to Avatar Overlay
              </p>
              <p className="mt-1 text-xs text-muted">
                Drag the avatar anywhere, scroll or drag its corner to resize, and hover for controls.
              </p>
              <button
                type="button"
                onClick={() => setWindowState("open")}
                className="mt-3 rounded-lg border border-hairline bg-surface-muted px-3 py-1.5 text-xs font-medium text-accent hover:bg-canvas cursor-pointer"
              >
                Restore Main Window
              </button>
            </div>
            <AvatarOverlay onRestore={() => setWindowState("open")} />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <OnboardingPreview from={initialStep} />
          </div>
        )}
      </div>
      <VoicePrefetch />
    </div>
  );
};

const onboarding = previewParams.get("onboarding") as FlowStep | null;

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <PreviewApp initialStep={onboarding ?? "done"} />
  </React.StrictMode>,
);
