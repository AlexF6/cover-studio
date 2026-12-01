import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // En desarrollo en el navegador, el backend de análisis corre en scripts/dev_preview_server.py
    proxy: { "/api": "http://127.0.0.1:4173" },
  },
});
