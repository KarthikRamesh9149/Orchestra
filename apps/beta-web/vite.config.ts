import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { createViteNoticePlugin } from "../../scripts/desktop/build-notices.mjs";

export default defineConfig(({ command }) => ({
  // The default HTML glob can miss the entry in an isolated checkout. A late
  // dependency scan then reloads the page while the user is typing.
  ...(command === "serve" ? { optimizeDeps: { entries: ["index.html"] } } : {}),
  plugins: [react(), createViteNoticePlugin({root: fileURLToPath(new URL("../../", import.meta.url))})]
}));
