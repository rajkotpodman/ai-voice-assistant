import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "path";
import { voiceAssets } from "./scripts/voice-assets";

const host = process.env.TAURI_DEV_HOST;

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), voiceAssets()],

  // Path aliases
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
      "@/bindings": resolve(__dirname, "./src/bindings.ts"),
    },
  },

  // Multiple entry points for main app, overlay, assistant panel, reminders and
  // the floating meeting pill
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        overlay: resolve(__dirname, "src/overlay/index.html"),
        assistant: resolve(__dirname, "src/assistant/index.html"),
        reminder: resolve(__dirname, "src/reminder/index.html"),
        meeting: resolve(__dirname, "src/meeting/index.html"),
        hud: resolve(__dirname, "hud.html"),
        avatar: resolve(__dirname, "avatar.html"),
      },
    },
  },

  // 1. prevent vite from obscuring rust errors
  clearScreen: false,
  // 2. bind to 0.0.0.0:3000 for AI Studio preview environment
  server: {
    port: 3000,
    host: host || "0.0.0.0",
    allowedHosts: true,
    watch: {
      // 3. tell vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
