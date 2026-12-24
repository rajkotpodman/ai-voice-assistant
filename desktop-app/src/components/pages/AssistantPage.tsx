import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { commands } from "@/bindings";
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

/**
 * The assistant as a feature rather than a settings page: how to call it up
 * (the hero, where the keys are also the way to change them), what it thinks
 * and speaks with, then plain rows — a name, a short (i), and the control.
 * Extra detail appears under a row only while its feature is on (memory shows
 * what it remembers right there). Profiles open a window of their own, because
 * editing a persona is long-form work.
 */
export const AssistantPage: React.FC = () => {
  const { t } = useTranslation();
  const { settings, getSetting } = useSettings();
  const run = useSettingCommand();
  const [profilesOpen, setProfilesOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const enabled = settings?.assistant_enabled ?? true;
  const ttsEnabled = settings?.assistant_tts_enabled ?? false;
  const holdToTalk = getSetting("assistant_push_to_talk") ?? true;

  // Direct inline Ask & Voice test box so typing + Enter + TTS work right inside AssistantPage.
  const [promptInput, setPromptInput] = useState("");
  const [asking, setAsking] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [askError, setAskError] = useState<string | null>(null);
  const [ttsStatus, setTtsStatus] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    const unlisteners: Array<() => void> = [];
    void listen<string>("assistant-token", (e) => {
      if (mounted) setReplyText((prev) => prev + e.payload);
    }).then((u) => unlisteners.push(u));
    void listen<string>("assistant-done", (e) => {
      if (mounted) {
        if (e.payload) setReplyText(e.payload);
        setAsking(false);
      }
    }).then((u) => unlisteners.push(u));
    void listen<{ code?: string; detail?: string }>("assistant-error", (e) => {
      if (mounted) {
        setAskError(e.payload?.detail || e.payload?.code || "Assistant request failed.");
        setAsking(false);
      }
    }).then((u) => unlisteners.push(u));
    return () => {
      mounted = false;
      unlisteners.forEach((u) => u());
    };
  }, []);

  const handleDirectAsk = async () => {
    const q = promptInput.trim();
    if (!q || asking) return;
    setAsking(true);
    setAskError(null);
    setReplyText("");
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

  const handleSpeakReply = async () => {
    const text = replyText.trim() || "Voice reply test is working.";
    setTtsStatus("Checking voice engine...");
    try {
      const res = await commands.assistantTestTts(text);
      if (res.status === "ok") {
        setTtsStatus("Spoke reply via configured TTS engine.");
        return;
      }
    } catch {
      // fall through to Windows SAPI / Web Speech API fallback
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      window.speechSynthesis.speak(utter);
      setTtsStatus("Local Kokoro server not running — using Windows system voice fallback.");
    } else {
      setTtsStatus("TTS unavailable on this system.");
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

          <SettingsGroup className="mt-6" title="Ask & Voice Studio">
            <div className="space-y-3 p-4">
              <div className="flex flex-wrap gap-2">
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
                  placeholder="Type a prompt for the AI Assistant and press Enter..."
                  className="min-w-0 flex-1 rounded-xl border border-hairline bg-canvas px-3.5 py-2 text-sm text-ink placeholder:text-muted focus:border-accent focus:outline-none"
                />
                <Button
                  size="sm"
                  disabled={asking || !promptInput.trim()}
                  onClick={() => void handleDirectAsk()}
                >
                  {asking ? "Thinking..." : "Ask AI"}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void commands.assistantToggleVoice()}
                >
                  Toggle Voice
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void handleSpeakReply()}
                >
                  Speak Reply
                </Button>
              </div>
              {askError && (
                <p role="alert" className="rounded-lg border border-error/30 bg-error/10 px-3 py-2 text-xs text-error">
                  {askError}
                </p>
              )}
              {replyText && (
                <div
                  data-testid="assistant-direct-reply"
                  className="rounded-xl border border-hairline bg-surface-muted px-3.5 py-2.5 text-sm text-ink whitespace-pre-wrap"
                >
                  {replyText}
                </div>
              )}
              {ttsStatus && (
                <p className="text-xs text-muted">{ttsStatus}</p>
              )}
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
