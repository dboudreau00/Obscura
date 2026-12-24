import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * One function for as long as a component is there, which does what the latest one would. For what is handed to rows of
 * a long list: with a new function for every picture all of them would have to be drawn again, for a tick at one.
 */
export function useSteady<A extends unknown[], R>(latest: (...args: A) => R): (...args: A) => R {
  const now = useRef(latest);
  useLayoutEffect(() => {
    now.current = latest;
  });
  return useCallback((...args: A) => now.current(...args), []);
}
