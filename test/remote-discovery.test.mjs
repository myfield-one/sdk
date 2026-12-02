import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteClient } from "../src/remote/client.ts";
import { FEED_TICKET, fakeWebSocketClass, feedTicketResponse } from "./helpers.mjs";

const meta = { objectId: "note", versionId: "D", parentVersionIds: ["C"], extra: true };
const head = { versionId: "D", headVersionMeta: meta };
const hint = { objectId: "note", versionId: "D" };
const code = expected => error => error.code === expected;
const collect = async stream => { const values = []; for await (const value of stream) values.push(value); return values; };
function setup(handler, options = {}) {
  const calls = [], sockets = [];
  const remote = createRemoteClient({ apiBase: "https://api.example.com", bucketId: "bucket", mfid: "alias",
    getCredential: () => ({ token: "token" }), fetch: async (url, init) => {
      calls.push({ url: new URL(url), ...init });
      return handler(calls.at(-1));
    },
    WebSocket: fakeWebSocketClass(sockets), ...options,
  }).getBucket();
  return { remote, calls, sockets };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function opened(options = {}) {
  const env = setup(() => feedTicketResponse(options.expiresInMs), options.client);
  const opening = env.remote.watchFeed(options.watch);
  await tick();
  return { ...env, opening, socket: env.sockets[0] };
}

for (const history of [null, [], ["D", "C", "A"], ["D"]]) {
  test(`current preserves ancestry evidence ${JSON.stringify(history)}`, async () => {
    const value = { ...head, history };
    const { remote, calls } = setup(() => Response.json(value));
    assert.deepEqual(await remote.getCurrent("note", { knownVersionId: history?.length === 1 ? "D" : "A" }), value);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.searchParams.get("have"), history?.length === 1 ? "D" : "A");
    assert.equal(calls[0].url.searchParams.has("knownVersionId"), false);
  });
}
test("normal pulls omit have and nullable have never becomes a version ID", async () => {
  const { remote, calls } = setup(() => Response.json(head));
  for (const knownVersionId of [undefined, null]) assert.deepEqual(await remote.getCurrent("note", { knownVersionId }), head);
  assert.ok(calls.every(call => call.url.search === "?miss=null"));
});
test("missing objects with requested history remain null", async () => {
  const { remote } = setup(() => Response.json({ versionId: null, headVersionMeta: null, history: [] }));
  assert.equal(await remote.getCurrent("missing", { knownVersionId: "old" }), null);
});
for (const history of [undefined, false, ["D", "C"], ["A", "D"], ["D", "D", "A"]]) {
  test(`invalid or absent requested ancestry fails visibly: ${JSON.stringify(history)}`, async () => {
    const { remote } = setup(() => Response.json({ ...head, history }));
    await assert.rejects(remote.getCurrent("note", { knownVersionId: "A" }), code("INVALID_RESPONSE"));
  });
}
test("ancestry has no client-side Worker history limit", async () => {
  const history = ["D", ...Array.from({ length: 300 }, (_, i) => `v${i}`), "A"];
  const { remote } = setup(() => Response.json({ ...head, history }));
  assert.deepEqual((await remote.getCurrent("note", { knownVersionId: "A" })).history, history);
});
test("fixed-anchor history pages preserve metadata and opaque cursors", async () => {
  const cursor = "opaque:+/ with spaces";
  const { remote, calls } = setup(call => Response.json({ ...meta,
    history: call.url.searchParams.has("cursor") ? ["A"] : ["D", "C"],
    nextCursor: call.url.searchParams.has("cursor") ? null : cursor,
  }));
  const first = await remote.listVersions("note", "D", { cursor: null, limit: 300 });
  const last = await remote.listVersions("note", "D", { cursor: first.nextCursor });
  assert.equal(first.extra, true); assert.deepEqual(last.history, ["A"]); assert.equal(last.nextCursor, null);
  assert.equal(calls[0].url.searchParams.get("limit"), "300");
  assert.equal(calls[1].url.searchParams.get("cursor"), cursor);
  assert.ok(calls.every(call => call.url.pathname.endsWith("/versions/D/meta") && call.url.searchParams.get("history") === "full"));
});
for (const [options, history] of [
  [{}, []], [{ cursor: null }, []], [{ cursor: "" }, []],
  [{}, ["C", "D"]], [{}, ["D", "D"]], [{ cursor: "next" }, ["C", "C"]],
]) {
  test(`history rejects invalid page ${JSON.stringify({ options, history })}`, async () => {
    const { remote } = setup(() => Response.json({ ...meta, history, nextCursor: null }));
    await assert.rejects(remote.listVersions("note", "D", options), code("INVALID_RESPONSE"));
  });
}
test("later history pages can end without repeating the anchor", async () => {
  let history = ["A"];
  const { remote } = setup(() => Response.json({ ...meta, history, nextCursor: null }));
  assert.deepEqual((await remote.listVersions("note", "D", { cursor: "next" })).history, ["A"]);
  history = [];
  assert.deepEqual((await remote.listVersions("note", "D", { cursor: "end" })).history, []);
});
test("index null cursor chains into the first feed page without stringification", async () => {
  const index = { bucketId: "bucket", objects: [], feedCursor: null, hasMoreFeed: true, extra: true };
  const { remote, calls } = setup(call => Response.json(call.url.pathname.endsWith("objects:index") ? index
    : { entries: [hint], cursor: "feed:1", hasMore: false, extra: true }));
  const snapshot = await remote.getIndex();
  assert.deepEqual(snapshot, index);
  const page = await remote.listFeed({ cursor: snapshot.feedCursor });
  assert.deepEqual(page.entries, [hint]); assert.equal(page.extra, true);
  assert.equal(calls[1].url.search, "");
  await remote.listFeed({ cursor: page.cursor, limit: 2 });
  assert.equal(calls[2].url.searchParams.get("cursor"), "feed:1");
  assert.equal(calls[2].url.searchParams.get("limit"), "2");
});
test("empty feed cursor can be reused at startup", async () => {
  const { remote, calls } = setup(() => Response.json({ entries: [], cursor: "", hasMore: false }));
  const first = await remote.listFeed();
  assert.deepEqual(await remote.listFeed({ cursor: first.cursor }), first);
  assert.ok(calls.every(call => call.url.search === ""));
});
for (const invoke of [r => r.getIndex(), r => r.listFeed(), r => r.listVersions("note", "D")]) {
  test("discovery rejects malformed responses and preserves retryable indexing failures", async () => {
    let unavailable = false;
    const { remote, calls } = setup(() => unavailable
      ? Response.json({ code: "SYNC_HISTORY_INDEXING", details: { retryable: true } }, { status: 503 })
      : Response.json({}));
    await assert.rejects(invoke(remote), code("INVALID_RESPONSE"));
    unavailable = true;
    await assert.rejects(invoke(remote), error => error.code === "SYNC_HISTORY_INDEXING" && error.retryable && error.status === 503);
    assert.equal(calls.length, 2);
  });
}
test("invalid pagination fails before HTTP without imposing a Worker maximum", async () => {
  const { remote, calls } = setup(() => assert.fail("HTTP should not run"));
  for (const options of [{ cursor: false }, { cursor: 123 }, { limit: NaN }, { limit: 0 }, { limit: 1.5 }]) {
    await assert.rejects(remote.listFeed(options), code("INVALID_INPUT"));
  }
  assert.equal(calls.length, 0);
});
test("watchFeed exchanges a ticket, opens the socket and waits for readiness", async () => {
  const { remote, calls, sockets } = setup(() => feedTicketResponse());
  let isOpen = false;
  const opening = remote.watchFeed().then(stream => { isOpen = true; return stream; });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url.pathname, "/v1/api/sync/buckets/bucket/feed/ticket");
  assert.equal(calls[0].headers.get("authorization"), "Bearer token");
  const [socket] = sockets;
  assert.equal(socket.url.href, "wss://api.example.com/v1/api/sync/buckets/bucket/feed/socket");
  assert.deepEqual(socket.protocols, ["myfield.feed.v1", `myfield.ticket.${FEED_TICKET}`]);
  assert.equal(socket.url.href.includes(FEED_TICKET), false);
  socket.open();
  await tick();
  assert.equal(isOpen, false);
  socket.ready();
  const iterator = await opening;
  assert.equal(isOpen, true);
  socket.message({ type: "future" });
  socket.message({ type: "hints", entries: [{ ...hint, bucketId: "bucket" }, { objectId: "other", versionId: "E" }] });
  socket.serverClose(1000);
  const values = [];
  await assert.rejects(async () => { for await (const value of iterator) values.push(value); }, code("NETWORK_ERROR"));
  assert.deepEqual(values, [hint, { objectId: "other", versionId: "E" }]);
  assert.equal(calls.length, 1);
});
test("an http apiBase opens ws and ticket errors surface without a socket", async () => {
  const sockets = [];
  const local = createRemoteClient({ apiBase: "http://localhost:8787", bucketId: "bucket", mfid: "alias",
    getCredential: () => ({ token: "token" }), fetch: async () => feedTicketResponse(),
    WebSocket: fakeWebSocketClass(sockets),
  }).getBucket();
  const opening = local.watchFeed();
  await tick();
  assert.equal(sockets[0].url.protocol, "ws:");
  sockets[0].ready();
  await (await opening).return();
  const unavailable = setup(() => Response.json({ code: "FEED_TRANSPORT_UNAVAILABLE", details: { retryable: false } }, { status: 503 }));
  await assert.rejects(unavailable.remote.watchFeed(), error => error.code === "FEED_TRANSPORT_UNAVAILABLE" && !error.retryable);
  assert.equal(unavailable.sockets.length, 0);
  const revoked = setup(() => Response.json({ code: "GRANT_REVOKED", message: "grant revoked" }, { status: 403 }));
  await assert.rejects(revoked.remote.watchFeed(), error => error.code === "GRANT_REVOKED" && error.status === 403 && !error.retryable);
  assert.equal(revoked.sockets.length, 0);
});
test("a ticket route missing on an older API reports the transport as unavailable", async () => {
  const missing = setup(() => new Response("Not found", { status: 404 }));
  await assert.rejects(missing.remote.watchFeed(), error => error.code === "FEED_TRANSPORT_UNAVAILABLE"
    && error.status === 404 && !error.retryable && error.cause?.code === "HTTP_ERROR");
  assert.equal(missing.sockets.length, 0);
  const coded = setup(() => Response.json({ code: "APP_BUCKET_NOT_FOUND" }, { status: 404 }));
  await assert.rejects(coded.remote.watchFeed(), error => error.code === "APP_BUCKET_NOT_FOUND" && error.status === 404);
  const failing = setup(() => new Response("Bad gateway", { status: 502 }));
  await assert.rejects(failing.remote.watchFeed(), error => error.code === "HTTP_ERROR" && error.status === 502 && error.retryable);
  assert.equal(coded.sockets.length + failing.sockets.length, 0);
});
for (const body of [{}, { ticket: "short", subscriptionExpiresAt: new Date().toISOString() },
  { ticket: "bad ticket with spaces", subscriptionExpiresAt: new Date().toISOString() },
  { ticket: FEED_TICKET, subscriptionExpiresAt: "never" }]) {
  test(`invalid ticket responses fail before opening a socket: ${JSON.stringify(body)}`, async () => {
    const { remote, sockets } = setup(() => Response.json(body));
    await assert.rejects(remote.watchFeed(), code("INVALID_RESPONSE"));
    assert.equal(sockets.length, 0);
  });
}
test("a missing WebSocket implementation reports an unavailable transport", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  delete globalThis.WebSocket;
  try {
    const { remote } = setup(() => feedTicketResponse(), { WebSocket: undefined });
    await assert.rejects(remote.watchFeed(), code("FEED_TRANSPORT_UNAVAILABLE"));
  } finally {
    if (previous) Object.defineProperty(globalThis, "WebSocket", previous);
  }
});
for (const [message, label] of [[{ type: "hints", entries: [hint] }, "hint before readiness"], ["not-json", "invalid JSON"], ["[]", "non-object"]]) {
  test(`malformed socket messages fail without reconnecting: ${label}`, async () => {
    const { opening, socket, calls, sockets } = await opened();
    socket.open();
    socket.message(message);
    await assert.rejects(opening, code("INVALID_RESPONSE"));
    assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: "client closed" }]);
    assert.equal(calls.length, 1); assert.equal(sockets.length, 1);
  });
}
test("an invalid hint after readiness fails the stream", async () => {
  const { opening, socket } = await opened();
  socket.ready();
  const iterator = await opening;
  socket.message({ type: "hints", entries: [hint, {}] });
  await assert.rejects(iterator.next(), code("INVALID_RESPONSE"));
  assert.equal(socket.closeCalls.length, 1);
});
for (const [closeCode, expected, afterReady] of [
  [4001, error => error.code === "FEED_SUBSCRIPTION_EXPIRED" && error.retryable && error.retryAfterMs === 0, true],
  [4003, error => error.code === "GRANT_REVOKED" && error.status === 403 && !error.retryable, true],
  [1011, error => error.code === "NETWORK_ERROR" && error.retryable && error.message === "Feed socket closed", true],
  [1006, error => error.code === "NETWORK_ERROR" && error.retryable && error.message === "Feed socket could not connect", false],
]) {
  test(`close code ${closeCode} maps to a typed feed error`, async () => {
    const { opening, socket } = await opened();
    if (!afterReady) {
      socket.serverClose(closeCode);
      await assert.rejects(opening, expected);
      return;
    }
    socket.ready();
    const iterator = await opening;
    const pending = iterator.next();
    socket.serverClose(closeCode);
    await assert.rejects(pending, expected);
  });
}
test("closing an opened stream before iteration closes the socket", async () => {
  const { opening, socket, calls } = await opened();
  socket.ready();
  const iterator = await opening;
  await iterator.return();
  assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: "client closed" }]);
  assert.equal(calls.length, 1);
});
test("abort during a pending read preserves its reason and closes the socket", async () => {
  const controller = new AbortController();
  const { opening, socket } = await opened({ watch: { signal: controller.signal } });
  socket.ready();
  const iterator = await opening;
  const pending = iterator.next(), reason = new DOMException("Cancelled", "AbortError");
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(socket.closeCalls.length, 1);
});
test("abort while awaiting readiness rejects watchFeed and closes the socket", async () => {
  const controller = new AbortController();
  const { opening, socket } = await opened({ watch: { signal: controller.signal } });
  socket.open();
  const reason = new DOMException("Cancelled opening", "AbortError");
  controller.abort(reason);
  await assert.rejects(opening, error => error === reason);
  assert.equal(socket.closeCalls.length, 1);
});
test("buffered hints are not emitted after abort", async () => {
  const controller = new AbortController();
  const { opening, socket } = await opened({ watch: { signal: controller.signal } });
  socket.ready();
  const iterator = await opening;
  socket.message({ type: "hints", entries: [hint] });
  const reason = new DOMException("Stale", "AbortError");
  controller.abort(reason);
  await assert.rejects(iterator.next(), error => error === reason);
});
test("heartbeat pings, accepts pong and fails after a missed pong", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { opening, socket } = await opened();
  socket.ready();
  const iterator = await opening;
  t.mock.timers.tick(50_000);
  assert.deepEqual(socket.sent, ["ping"]);
  socket.message("pong");
  t.mock.timers.tick(50_000);
  assert.deepEqual(socket.sent, ["ping", "ping"]);
  const pending = iterator.next();
  t.mock.timers.tick(15_000);
  await assert.rejects(pending, error => error.code === "NETWORK_ERROR" && error.message.includes("heartbeat"));
  assert.equal(socket.closeCalls.length, 1);
});
for (const [label, connect] of [["stalled handshake", () => {}], ["open without ready", socket => socket.open()]]) {
  test(`readiness times out as a retryable network error: ${label}`, async t => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const { opening, socket } = await opened();
    connect(socket);
    t.mock.timers.tick(14_999);
    assert.equal(socket.closeCalls.length, 0);
    t.mock.timers.tick(1);
    await assert.rejects(opening, error => error.code === "NETWORK_ERROR" && error.retryable &&
      error.message.includes("did not become ready"));
    assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: "client closed" }]);
  });
}
test("readiness clears the ready timeout", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { opening, socket } = await opened();
  t.mock.timers.tick(10_000);
  socket.ready();
  const iterator = await opening;
  t.mock.timers.tick(20_000);
  assert.equal(socket.closeCalls.length, 0);
  socket.message({ type: "hints", entries: [hint] });
  assert.deepEqual((await iterator.next()).value, hint);
  await iterator.return();
});
test("the SDK closes before subscription expiry with a retry-now error", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { opening, socket } = await opened({ expiresInMs: 61_000 });
  socket.ready();
  const iterator = await opening;
  const pending = iterator.next();
  t.mock.timers.tick(1_500);
  await assert.rejects(pending, error => error.code === "FEED_SUBSCRIPTION_EXPIRED" && error.retryAfterMs === 0);
  assert.equal(socket.closeCalls.length, 1);
});
