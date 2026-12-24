import React from "react";
import ReactDOM from "react-dom/client";

async function mountHud() {
  if (!("__TAURI_INTERNALS__" in window)) {
    await import("./preview/mockBackend");
  }
  const { FloatingRobotHud } = await import("./components/FloatingRobotHud");
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <FloatingRobotHud />
    </React.StrictMode>,
  );
}

void mountHud();
