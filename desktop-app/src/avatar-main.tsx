import React from "react";
import ReactDOM from "react-dom/client";

async function mountAvatar() {
  if (!("__TAURI_INTERNALS__" in window)) {
    await import("./preview/mockBackend");
  }
  const { AvatarOverlay } = await import("./components/AvatarOverlay");
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <AvatarOverlay standalone />
    </React.StrictMode>,
  );
}

void mountAvatar();
