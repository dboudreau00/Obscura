import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // The server holds accounts and opaque key wraps only — never plaintext.
      "/v1": { target: "http://localhost:8787", changeOrigin: true },
    },
  },
  worker: { format: "es" },
  build: {
    // The second page is where Google's sign-in window comes back to.
    rollupOptions: { input: ["index.html", "oauth.html"] },
  },
});
