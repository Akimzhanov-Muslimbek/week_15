import { defineConfig } from "vite";
import { resolve } from "node:path";
import { nodePolyfills } from "vite-plugin-node-polyfills";

const projectRoot = resolve(process.cwd());
const hasEmbeddedWindowsDrive = process.platform !== "win32" && /\/[A-Za-z]:\//.test(projectRoot);

export default defineConfig({
  plugins: [
    nodePolyfills({
      include: ["assert", "buffer", "crypto", "events", "process", "stream", "util"],
      globals: { Buffer: true, global: true, process: true }
    })
  ],
  root: projectRoot,
  envDir: resolve(projectRoot, "app"),
  publicDir: resolve(projectRoot, "app", "public"),
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    cors: false,
    fs: {
      allow: [projectRoot, resolve(projectRoot, "app")],
      // Vite rejects colon-containing Linux paths; this fallback is loopback-only.
      strict: !hasEmbeddedWindowsDrive
    }
  },
  build: {
    outDir: resolve(projectRoot, "app", "dist"),
    emptyOutDir: true
  }
});
