import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { vaultClient } from "./vaultClient.ts";

/**
 * Lock the vault when the tab goes away.
 *
 * `pagehide` rather than `beforeunload`: it fires on mobile when the tab is discarded, which
 * `beforeunload` does not. The worker dies with the page either way, but calling `shut()` makes the
 * key overwrite explicit rather than trusting the browser to reclaim the memory promptly.
 */
window.addEventListener("pagehide", () => void vaultClient().shut());
// Back from the browser's page cache with a worker that has locked itself and a page that does not know.
window.addEventListener("pageshow", (event) => {
  if (event.persisted) window.location.reload();
});

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
