import { useCallback, useEffect, useState } from "react";

import { isGoodbye, messageOf } from "./actions.ts";
import { useChanges } from "./changes.ts";
import type { CallName, Params, Result } from "./protocol.ts";
import type { OpenPlace } from "./vaultClient.ts";

/**
 * Something that is made from the whole vault: asked for when the page is ready, and again after every change. What is
 * known stays on the screen meanwhile.
 */
export function useIndexed<K extends CallName>(
  place: OpenPlace,
  name: K,
  params: Params<K>,
  ready = true,
): { value: Result<K> | null; problem: string | null; again: () => void } {
  const [value, setValue] = useState<Result<K> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const changes = useChanges(place);
  const key = JSON.stringify(params);

  useEffect(() => {
    if (!ready) return;
    let current = true;
    place.call(name, JSON.parse(key) as Params<K>).then(
      (result) => {
        if (!current) return;
        setValue(result);
        setProblem(null);
      },
      (error: unknown) => {
        if (current && !isGoodbye(error)) setProblem(messageOf(error));
      },
    );
    return () => {
      current = false;
    };
  }, [place, name, key, ready, changes, attempt]);

  return { value, problem, again: useCallback(() => setAttempt((now) => now + 1), []) };
}
