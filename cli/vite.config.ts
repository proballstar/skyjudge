import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// One plain JavaScript file with no dependencies, so npx has nothing else to install.
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  build: {
    ssr: "src/main.ts",
    target: "node20",
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: { output: { entryFileNames: "cli.js", banner: "#!/usr/bin/env node" } },
  },
});
