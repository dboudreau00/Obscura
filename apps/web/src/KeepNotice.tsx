/**
 * For a vault in the browser's own storage: whether the browser has promised to keep it.
 *
 * Chrome decides by itself and mostly says no at first, Firefox asks the person, Safari deletes what has not
 * been visited for a week. None of them say so anywhere else.
 */

import { useEffect, useState } from "react";

import { useAction } from "./actions.ts";

export function KeepNotice() {
  const [state, setState] = useState<"unknown" | "kept" | "not kept" | "refused">("unknown");
  const action = useAction();

  useEffect(() => {
    let current = true;
    navigator.storage.persisted().then(
      (kept) => current && setState(kept ? "kept" : "not kept"),
      () => current && setState("not kept"),
    );
    return () => {
      current = false;
    };
  }, []);

  if (state === "unknown" || state === "kept") return null;
  return (
    <div className="notice keep">
      <p>
        This vault is only in this browser, and the browser may delete it when space runs low or the site's data is
        cleared. Export your files and save a key backup from time to time.
        {state === "refused" && " The browser did not agree to keep it."}
      </p>
      {state === "not kept" && (
        <button
          type="button"
          disabled={action.busy}
          onClick={() => void action.run(async () => setState((await navigator.storage.persist()) ? "kept" : "refused"))}
        >
          Ask the browser to keep it
        </button>
      )}
    </div>
  );
}
