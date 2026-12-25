/// <reference types="vite/client" />

// A global of VS Code's webviews.
declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
