/**
 * Catches render errors so a bug cannot white-screen the console.
 *
 * The stakes here are higher than usual. A blank page in most apps is an annoyance; in a vault
 * console it arrives while the user is midway through an import, and their reasonable conclusion is
 * that something happened to their files. So the fallback says the two things that are actually
 * true and actually reassuring: nothing was written, and the vault is untouched.
 *
 * It also locks the vault. If the UI is in an unknown state, the safest thing to do with a master
 * key sitting in the worker is to get rid of it.
 */

import { Component, type ErrorInfo, type ReactNode } from "react";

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
    void vaultClient()
      .lock()
      .catch(() => {
        /* Already locked, or the worker is gone. Either way the key is not reachable. */
      });
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="shell">
        <section className="panel danger">
          <h2>Something in the interface broke</h2>
          <p>
            Your vault is fine. This is a bug in the page, not in your files — nothing was written,
            and the vault has been locked as a precaution.
          </p>
          <p className="code">{error.message}</p>
          <div className="row">
            <button onClick={() => window.location.reload()}>Reload the console</button>
            <button className="link" onClick={() => this.setState({ error: null })}>
              Try to carry on
            </button>
          </div>
          <p className="hint">
            Nothing about this error has been sent anywhere. If you want to report it, copy the
            message above — but check it first: error text can contain file names.
          </p>
        </section>
      </div>
    );
  }
}
