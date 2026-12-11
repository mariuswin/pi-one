import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `npm run dev`: start hubd first and pass its link, e.g.
//   HUBD_URL='http://127.0.0.1:41367/?token=…' npm run dev
const hubd = process.env.HUBD_URL ? new URL(process.env.HUBD_URL) : undefined;
const headers = hubd ? { authorization: `Bearer ${hubd.searchParams.get("token")}`, origin: `${hubd.protocol}//${hubd.host}` } : undefined;
const target = hubd ? `${hubd.protocol}//${hubd.host}` : "http://127.0.0.1:7317";

export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 4000 },
  server: {
    proxy: {
      "/api": { target, headers, changeOrigin: true },
      "/ws": { target: target.replace("http", "ws"), ws: true, headers, changeOrigin: true },
    },
  },
});
