import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Bundle for the VS Code extension's webview (see ../vscode): one entry script and one stylesheet
// with fixed names, which the extension links with webview URIs; lazy chunks (mermaid diagrams,
// code languages) load relative to the entry.
export default defineConfig({
	plugins: [react()],
	base: "./",
	build: {
		outDir: "../vscode/media",
		emptyOutDir: true,
		chunkSizeWarningLimit: 4000,
		cssCodeSplit: false,
		rollupOptions: {
			input: "src/webview.tsx",
			output: {
				entryFileNames: "webview.js",
				chunkFileNames: "chunks/[name]-[hash].js",
				assetFileNames: (a) => (a.names?.some((n) => n.endsWith(".css")) ? "webview.css" : "assets/[name]-[hash][extname]"),
			},
		},
	},
});
