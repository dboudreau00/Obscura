/**
 * Catches render errors so a bug cannot white-screen the console.
 *
 * The stakes here are higher than usual. A blank page in most apps is an annoyance; in a vault
 * console it arrives while the user is midway through an import, and their reasonable conclusion is
 * that something happened to their files. So the fallback says that it did not.
 *
 * It also locks the vault. If the UI is in an unknown state, the safest thing to do with a master
 * key sitting in the worker is to get rid of it.
 */

import { Component, type ErrorInfo, type ReactNode } from "react";

import { takeAllBack } from "./pictures.ts";
import { vaultClient } from "./vaultClient.ts";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Deliberately not sent anywhere. There is no error-reporting endpoint in this product and
    // there should not be: a stack trace from a vault console can carry a file path, and file paths
    // are exactly what the encryption is hiding.
    console.error("Obscura UI error", error, info.componentStack);
    takeAllBack();
    void vaultClient().shut();
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="shell">
        <main className="broken">
          <section className="panel" role="alert">
            <h1>This page has broken</h1>
            <p>Your files are not affected. The vault has been locked, to be safe.</p>
            <p className="code">{error.message}</p>
            <p className="hint">
              Nothing about this was sent anywhere. If you want to report it, look at the message first: it can have a
              file name in it.
            </p>
            <div className="actions">
              <button type="button" className="primary" onClick={() => window.location.reload()}>
                Reload the page
              </button>
            </div>
          </section>
        </main>
      </div>
    );
  }
}
