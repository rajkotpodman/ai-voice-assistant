/**
 * Runtime detection that reliably distinguishes the real Tauri 2 desktop webview
 * from the browser preview (where `@tauri-apps/api/mocks` also populates
 * `window.__TAURI_INTERNALS__`).
 */
export function isPreviewMode(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(
    (window as unknown as Record<string, unknown>).__SPEAKOFLOW_PREVIEW__,
  );
}

export function isRealTauri(): boolean {
  if (typeof window === "undefined") return false;
  if (isPreviewMode()) return false;
  return "__TAURI_INTERNALS__" in window;
}
