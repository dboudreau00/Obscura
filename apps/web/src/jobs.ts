/**
 * Long work, one at a time.
 *
 * Files dropped while others are on their way wait for their turn instead of competing with them. There is
 * one place on the screen that says what is running, and one button that stops it.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { Progress } from "./protocol.ts";
import type { JobOptions } from "./vaultClient.ts";

export interface RunningJob {
  /** What it does, in the words of a button: "Encrypting", "Checking". */
  label: string;
  progress: Progress | null;
  /** Jobs behind this one. */
  waiting: number;
  stopping: boolean;
}

export interface Jobs {
  current: RunningJob | null;
  /** Resolves with the result of the work, once its turn has come and it is done. */
  start: <T>(label: string, work: (options: JobOptions) => Promise<T>) => Promise<T>;
  /** Stop the one that is running. The ones behind it go on. */
  stop: () => void;
  /** Stop everything, and start nothing that is still waiting. */
  stopAll: () => void;
}

/** Work that never started because everything was stopped. Nobody needs to be told. */
export class NeverStarted extends Error {}

export function useJobs(): Jobs {
  const [current, setCurrent] = useState<RunningJob | null>(null);
  const tail = useRef<Promise<unknown>>(Promise.resolve());
  const waiting = useRef(0);
  const running = useRef<AbortController | null>(null);
  /** Goes up when everything is stopped. Work from an earlier count is not started any more. */
  const era = useRef(0);

  const start = useCallback(<T>(label: string, work: (options: JobOptions) => Promise<T>): Promise<T> => {
    const mine = era.current;
    waiting.current++;
    setCurrent((job) => job && { ...job, waiting: waiting.current });
    const run = async (): Promise<T> => {
      waiting.current--;
      if (mine !== era.current) throw new NeverStarted();
      const controller = new AbortController();
      running.current = controller;
      setCurrent({ label, progress: null, waiting: waiting.current, stopping: false });
      try {
        return await work({
          signal: controller.signal,
          onProgress: (progress) => setCurrent((job) => job && { ...job, progress }),
        });
      } finally {
        running.current = null;
        setCurrent(null);
      }
    };
    const result = tail.current.then(run, run);
    tail.current = result.catch(() => {});
    return result;
  }, []);

  const stop = useCallback(() => {
    running.current?.abort();
    setCurrent((job) => job && { ...job, stopping: true });
  }, []);

  const stopAll = useCallback(() => {
    era.current++;
    stop();
  }, [stop]);

  return { current, start, stop, stopAll };
}

/** Have the browser ask before it closes the tab, while there is something to lose. */
export function useLeaveWarning(needed: boolean): void {
  useEffect(() => {
    if (!needed) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [needed]);
}
