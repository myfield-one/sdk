import { ClientError } from "../errors.ts";
import { isRecord } from "./http.ts";

/** An object/version notification that prompts feed catch-up, not an object payload.
 * @public
 */
export type FeedHint = { objectId: string; versionId: string };

export const FEED_SOCKET_PROTOCOL = "myfield.feed.v1";
export const FEED_TICKET_PROTOCOL_PREFIX = "myfield.ticket.";
export const FEED_PING_INTERVAL_MS = 50_000;
export const FEED_PONG_TIMEOUT_MS = 15_000;
export const FEED_EXPIRY_MARGIN_MS = 60_000;
export const FEED_READY_TIMEOUT_MS = 15_000;
const CLOSE_EXPIRED = 4001;
const CLOSE_REVOKED = 4003;

export function isFeedHint(value: unknown): value is FeedHint {
  return isRecord(value) && typeof value.objectId === "string" && value.objectId.length > 0
    && typeof value.versionId === "string" && value.versionId.length > 0;
}

function closeError(code: number, opened: boolean): ClientError {
  if (code === CLOSE_EXPIRED) {
    return new ClientError("FEED_SUBSCRIPTION_EXPIRED", "Feed subscription expired", { retryable: true, retryAfterMs: 0 });
  }
  if (code === CLOSE_REVOKED) return new ClientError("GRANT_REVOKED", "Feed authorization revoked", { status: 403 });
  return new ClientError("NETWORK_ERROR", opened ? "Feed socket closed" : "Feed socket could not connect", { retryable: true });
}

function protocolError(message: string, cause?: unknown): ClientError {
  return new ClientError("INVALID_RESPONSE", message, { cause });
}

/** Opens a hint socket and resolves after the server reports readiness. */
export async function openFeedSocket(
  create: () => WebSocket,
  options: { signal?: AbortSignal; expiresAt: number },
): Promise<AsyncGenerator<FeedHint>> {
  const { signal, expiresAt } = options;
  signal?.throwIfAborted();
  const socket = create();
  const queue: FeedHint[] = [];
  let ready = false, failure: unknown = null, settled = false;
  let wake: (() => void) | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveReady!: () => void, rejectReady!: (error: unknown) => void;
  const readiness = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });

  const cleanup = () => {
    if (pingTimer !== null) clearInterval(pingTimer);
    if (pongTimer !== null) clearTimeout(pongTimer);
    if (expiryTimer !== null) clearTimeout(expiryTimer);
    if (readyTimer !== null) clearTimeout(readyTimer);
    pingTimer = pongTimer = expiryTimer = readyTimer = null;
    signal?.removeEventListener("abort", onAbort);
    socket.removeEventListener("message", onMessage);
    socket.removeEventListener("close", onClose);
  };
  const close = () => {
    try { if (socket.readyState < 2) socket.close(1000, "client closed"); } catch {}
  };
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    failure = error;
    cleanup();
    close();
    if (!ready) rejectReady(error);
    wake?.();
  };
  function onAbort() { fail(signal?.reason); }
  function onClose(event: CloseEvent) { fail(closeError(event.code, ready)); }
  function onMessage(event: MessageEvent) {
    if (event.data === "pong") {
      if (pongTimer !== null) clearTimeout(pongTimer);
      pongTimer = null;
      return;
    }
    let value: unknown;
    try { value = JSON.parse(String(event.data)); }
    catch (cause) { fail(protocolError("Invalid feed message", cause)); return; }
    if (!isRecord(value)) { fail(protocolError("Invalid feed message")); return; }
    if (value.type === "ready" && !ready) {
      ready = true;
      if (readyTimer !== null) clearTimeout(readyTimer);
      readyTimer = null;
      startTimers();
      resolveReady();
      return;
    }
    if (value.type !== "hints") return;
    if (!ready) { fail(protocolError("Feed change received before readiness")); return; }
    if (!Array.isArray(value.entries) || !value.entries.every(isFeedHint)) { fail(protocolError("Invalid feed hint")); return; }
    for (const entry of value.entries as FeedHint[]) queue.push({ objectId: entry.objectId, versionId: entry.versionId });
    wake?.();
  }
  function startTimers() {
    pingTimer = setInterval(() => {
      if (pongTimer !== null) return;
      try { socket.send("ping"); } catch {}
      pongTimer = setTimeout(() => fail(new ClientError("NETWORK_ERROR", "Feed socket heartbeat timed out", { retryable: true })),
        FEED_PONG_TIMEOUT_MS);
    }, FEED_PING_INTERVAL_MS);
    const remaining = Math.max(0, expiresAt - Date.now() - FEED_EXPIRY_MARGIN_MS);
    expiryTimer = setTimeout(() => fail(closeError(CLOSE_EXPIRED, true)), remaining);
  }

  signal?.addEventListener("abort", onAbort, { once: true });
  socket.addEventListener("message", onMessage);
  socket.addEventListener("close", onClose);
  // Covers both a stalled handshake and an open socket that never sends ready.
  readyTimer = setTimeout(() => fail(new ClientError("NETWORK_ERROR", "Feed socket did not become ready", { retryable: true })),
    FEED_READY_TIMEOUT_MS);

  async function* hints(): AsyncGenerator<FeedHint | undefined> {
    try {
      await readiness;
      // The only undefined yield is the readiness marker consumed below.
      yield undefined;
      for (;;) {
        while (queue.length) {
          signal?.throwIfAborted();
          yield queue.shift()!;
        }
        if (failure !== null) throw failure;
        await new Promise<void>(resolve => { wake = resolve; });
        wake = null;
      }
    } finally {
      settled = true;
      cleanup();
      close();
    }
  }
  const stream = hints();
  await stream.next();
  return stream as AsyncGenerator<FeedHint>;
}
