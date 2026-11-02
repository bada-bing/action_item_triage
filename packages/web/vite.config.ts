import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte()],
  // 4331 for the page and 4330 for the server are this tool's own, since the
  // defaults are where any other dev server starts too. A port taken is a
  // failure, not a move to the next one, so a link to the page never reaches
  // another.
  server: {
    port: 4331,
    strictPort: true,
    // The run is the server's to read and validate, so the page always asks it
    // rather than reaching for a file itself.
    proxy: {
      "/api/events": { target: "ws://localhost:4330", ws: true },
      "/api": "http://localhost:4330",
    },
  },
});
