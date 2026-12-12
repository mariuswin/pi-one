import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Bundles for the VS Code extension's webviews (see ../vscode): an entry script per panel (chat:
// webview.js, graph: graph.js) and one shared stylesheet, with fixed names the extension links
// with webview URIs. Code both use (React, the hubd client) lands in a shared chunk; lazy chunks
// (mermaid diagrams, code languages) load relative to the entry.
export default defineConfig({
	plugins: [react()],
	base: "./",
	build: {
		outDir: "../vscode/media",
		emptyOutDir: true,
		chunkSizeWarningLimit: 4000,
		cssCodeSplit: false,
		rollupOptions: {
			input: { webview: "src/webview.tsx", graph: "src/graphview.tsx" },
			output: {
				entryFileNames: "[name].js",
				chunkFileNames: "chunks/[name]-[hash].js",
				assetFileNames: (a) => (a.names?.some((n) => n.endsWith(".css")) ? "webview.css" : "assets/[name]-[hash][extname]"),
			},
		},
	},
});
