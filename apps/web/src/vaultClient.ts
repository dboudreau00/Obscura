/**
 * Main-thread handle to the crypto worker.
 *
 * Deliberately thin, and the rule it enforces is the important part: the main thread may request
 * operations and receive results, but never holds the master key. Anything that would move key
 * material across this boundary is a bug, not an optimisation.
 */

import type { CallName, Home, Params, Place, Progress, Reply, Request, Result } from "./protocol.ts";

/** An error from the worker. `code` tells what kind it is; `message` is meant to be shown. */
export class VaultError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface Waiting {
  resolve: (result: never) => void;
  reject: (error: Error) => void;
  onProgress?: (progress: Progress) => void;
}

export interface JobOptions {
  onProgress?: (progress: Progress) => void;
  signal?: AbortSignal;
}

export class VaultClient {
  /**
   * Called when Google does not accept the token any more, in the middle of whatever is running. Resolves with a
   * new one, or with null to give up.
   */
  onTokenNeeded: () => Promise<string | null> = async () => null;

  /** The opening that is on the screen. Called when something else than this tab has changed the vault. */
  private current: { session: number; onNews: () => void } | null = null;

  private readonly worker = new Worker(new URL("./crypto.worker.ts", import.meta.url), { type: "module" });
  private readonly waiting = new Map<number, Waiting>();
  private nextId = 1;

  constructor() {
    this.worker.addEventListener("message", (event: MessageEvent<Reply>) => {
      const reply = event.data;
      if ("ask" in reply) {
        this.onTokenNeeded()
          .catch(() => null)
          .then((token) => this.call(null, "answer", { ask: reply.ask, token }))
          .catch(() => {});
        return;
      }
      if ("news" in reply) {
        if (this.current?.session === reply.news) this.current.onNews();
        return;
      }
      const call = this.waiting.get(reply.id);
      if (!call) return;
      if ("progress" in reply) {
        call.onProgress?.(reply.progress);
        return;
      }
      this.waiting.delete(reply.id);
      if ("error" in reply) call.reject(new VaultError(reply.error.code, reply.error.message));
      else call.resolve(reply.result as never);
    });
    // The worker itself did not start, or died. Everything that waits for it would wait for ever.
    this.worker.addEventListener("error", () => {
      const error = new VaultError("worker", "The encryption part of this page has stopped. Reload the page.");
      for (const call of this.waiting.values()) call.reject(error);
      this.waiting.clear();
    });
  }

  call<K extends CallName>(
    session: number | null,
    name: K,
    params: Params<K>,
    options: JobOptions = {},
  ): Promise<Result<K>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, onProgress: options.onProgress });
      this.worker.postMessage({ id, session, name, params } satisfies Request<K>);
      options.signal?.addEventListener("abort", () => void this.call(session, "cancel", { job: id }).catch(() => {}), {
        once: true,
      });
    });
  }

  /** For {@link OpenPlace}. */
  listen(session: number, onNews: () => void): void {
    this.current = { session, onNews };
  }

  phraseCheck(phrase: string): Promise<Result<"phraseCheck">> {
    return this.call(null, "phraseCheck", { phrase });
  }

  /** Lock whatever is open. Never fails: it is what is left to do when something else has. */
  async shut(): Promise<void> {
    await this.call(null, "shut", {}).catch(() => {});
  }

  async open(home: Home): Promise<OpenPlace> {
    return new OpenPlace(this, await this.call(null, "open", { home }));
  }
}

/** Calls after which a list of files, or of the trash, is out of date. Also when they fail: some of it may be done. */
const CHANGES: ReadonlySet<CallName> = new Set<CallName>([
  "mkdir",
  "move",
  "moveAll",
  "upload",
  "remove",
  "removeAll",
  "trashRestore",
  "trashPurge",
  "trashEmpty",
  "repair",
  "importTakeout",
]);

/** One opening of one place. Its calls fail once the page has gone on to another one. */
export class OpenPlace {
  /** What was found there, according to the worker. */
  readonly found: Place;
  private readonly client: VaultClient;
  private changes = 0;
  private readonly listeners = new Set<() => void>();

  constructor(client: VaultClient, found: Place) {
    this.client = client;
    this.found = found;
    client.listen(found.session, this.tell);
  }

  private readonly tell = (): void => {
    this.changes++;
    for (const listener of this.listeners) listener();
  };

  call<K extends CallName>(name: K, params: Params<K>, options?: JobOptions): Promise<Result<K>> {
    const result = this.client.call(this.found.session, name, params, options);
    if (CHANGES.has(name)) result.then(this.tell, this.tell);
    return result;
  }

  /** For `useChanges`: hear about it whenever something in here is different, whichever page or device did it. */
  readonly onChange = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly countChanges = (): number => this.changes;

  /** The same place, looked at again. */
  async again(): Promise<OpenPlace> {
    return new OpenPlace(this.client, await this.call("look", {}));
  }
}

/** Singleton — one worker per tab keeps the unlocked key in a single place. */
let instance: VaultClient | null = null;
export function vaultClient(): VaultClient {
  return (instance ??= new VaultClient());
}
