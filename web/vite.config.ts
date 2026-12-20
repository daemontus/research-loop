import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const webRoot = fileURLToPath(new URL(".", import.meta.url));
const outDir = fileURLToPath(new URL("../dist/web", import.meta.url));

// The Dashboard is built to `dist/web` and served by the daemon at `/`.
export default defineConfig({
  root: webRoot,
  plugins: [react()],
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    strictPort: true,
    // `npm run dev:web` proxies the API to a locally running `pat-a-mat serve`.
    proxy: { "/api": "http://127.0.0.1:8787" },
  },
});
