import { ClientError } from "../errors.ts";
import { isRecord } from "./http.ts";
import type { RemoteBucketClient } from "./bucket.ts";

/** An object/version notification that prompts feed catch-up, not an object payload.
 * @public
 */
export type FeedHint = { objectId: string; versionId: string };

export function isFeedHint(value: unknown): value is FeedHint {
  return isRecord(value) && typeof value.objectId === "string" && value.objectId.length > 0
    && typeof value.versionId === "string" && value.versionId.length > 0;
}

const MIN_POLL_MS = 60_000;
const MAX_POLL_MS = 60 * MIN_POLL_MS;

function waitForPoll(delay: number, signal: AbortSignal, wakeOnReturn: boolean): Promise<void> {
  signal.throwIfAborted();
  const page = typeof document === "undefined" ? undefined : document;
  const browser = typeof window === "undefined" || !window.addEventListener ? undefined : window;
  const active = () => (!page || page.visibilityState === "visible" && page.hasFocus())
    && (typeof navigator === "undefined" || navigator.onLine !== false);
  if (!delay && active()) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + delay;
    const browserEvents = ["focus", "blur", "pageshow", "online", "offline"] as const;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      page?.removeEventListener("visibilitychange", onPageChange);
      for (const event of browserEvents) browser?.removeEventListener(event, onPageChange);
    };
    const finish = () => { cleanup(); resolve(); };
    const onAbort = () => { cleanup(); reject(signal.reason); };
    const schedule = () => {
      clearTimeout(timer);
      if (active()) timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
    };
    const onPageChange = () => {
      if (active() && wakeOnReturn) finish();
      else schedule();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    page?.addEventListener("visibilitychange", onPageChange);
    for (const event of browserEvents) browser?.addEventListener(event, onPageChange);
    schedule();
  });
}

export async function watchHttpFeed(
  bucket: Pick<RemoteBucketClient, "getIndex" | "listFeed">,
  ...sources: (AbortSignal | undefined)[]
): Promise<AsyncGenerator<FeedHint>> {
  const controller = new AbortController();
  const { signal } = controller;
  const listeners = sources.filter(source => source !== undefined).map(source => {
    const abort = () => controller.abort(source.reason);
    if (source.aborted) abort();
    else if (!signal.aborted) source.addEventListener("abort", abort, { once: true });
    return () => source.removeEventListener("abort", abort);
  });
  const cleanup = () => listeners.forEach(remove => remove());
  signal.addEventListener("abort", cleanup, { once: true });
  let interval = MIN_POLL_MS;
  const lengthenInterval = () => { interval = Math.min(interval * 2, MAX_POLL_MS); };
  const retryDelay = (error: unknown) => {
    signal.throwIfAborted();
    if (!(error instanceof ClientError) || !error.retryable) throw error;
    const delay = Math.max(interval, error.retryAfterMs ?? 0);
    lengthenInterval();
    return delay;
  };

  let cursor: string | null;
  async function readCursor() {
    for (;;) {
      signal.throwIfAborted();
      try { return (await bucket.getIndex({ signal })).feedCursor; }
      catch (error) { await waitForPoll(retryDelay(error), signal, false); }
    }
  }
  try { cursor = await readCursor(); }
  catch (error) { cleanup(); throw error; }

  let closed = false;
  async function* hints(): AsyncGenerator<FeedHint> {
    let delay = 0;
    let wakeOnReturn = true;
    let foundChanges = false;
    interval = MIN_POLL_MS;
    try {
      for (;;) {
        await waitForPoll(delay, signal, wakeOnReturn);
        let page;
        try { page = await bucket.listFeed({ cursor, signal }); }
        catch (error) {
          delay = retryDelay(error);
          wakeOnReturn = false;
          continue;
        }
        signal.throwIfAborted();
        if ((page.hasMore || page.entries.length) && (!page.cursor || page.cursor === cursor)) {
          throw new ClientError("INVALID_RESPONSE", "Feed cursor did not advance");
        }
        cursor = page.cursor;
        const latest = new Map(page.entries.map(hint => [hint.objectId, hint]));
        foundChanges ||= latest.size > 0;
        for (const hint of latest.values()) {
          signal.throwIfAborted();
          yield hint;
        }
        wakeOnReturn = true;
        if (page.hasMore) {
          delay = 0;
        } else {
          if (foundChanges) interval = MIN_POLL_MS;
          delay = interval;
          if (!foundChanges) lengthenInterval();
          foundChanges = false;
        }
      }
    } catch (error) {
      if (!closed) throw error;
    } finally {
      cleanup();
    }
  }

  const stream = hints();
  const close = () => {
    closed = true;
    controller.abort();
    cleanup();
  };
  const watched: AsyncGenerator<FeedHint> = {
    next: () => stream.next(),
    return(value) { close(); return stream.return(value); },
    throw(error) { close(); return stream.throw(error); },
    [Symbol.asyncIterator]() { return watched; },
  };
  const asyncDispose = Reflect.get(Symbol, "asyncDispose");
  if (typeof asyncDispose === "symbol") {
    Object.defineProperty(watched, asyncDispose, { value: async () => { await watched.return(undefined); } });
  }
  return watched;
}
