import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteClient } from "../src/remote/client.ts";

const meta = { objectId: "note", versionId: "D", parentVersionIds: ["C"], extra: true };
const head = { versionId: "D", headVersionMeta: meta };
const hint = { objectId: "note", versionId: "D" };
const code = expected => error => error.code === expected;
function setup(handler) {
  const calls = [];
  const remote = createRemoteClient({ apiBase: "https://api.example.com", bucketId: "bucket", mfid: "alias",
    getCredential: () => ({ token: "token" }), fetch: async (url, init) => {
      calls.push({ url: new URL(url), ...init });
      return handler(calls.at(-1));
    },
  }).getBucket();
  return { remote, calls };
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
test("watchFeed is ready with an empty snapshot cursor and paces historical pages", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const { remote, calls } = setup(call => {
    if (call.url.pathname.endsWith("objects:index")) {
      return Response.json({ bucketId: "bucket", objects: [], feedCursor: null, hasMoreFeed: true });
    }
    const cursor = call.url.searchParams.get("cursor");
    if (cursor === null) return Response.json({
      entries: [{ ...hint, versionId: "E" }, { ...hint, versionId: "F", extra: true }], cursor: "page:1", hasMore: true,
    });
    assert.equal(cursor, "page:1");
    return Response.json({ entries: [{ ...hint, versionId: "G" }], cursor: "page:2", hasMore: false });
  });
  const stream = await remote.watchFeed();
  assert.equal(calls.length, 1);
  assert.deepEqual(await stream.next(), { done: false, value: { ...hint, versionId: "F" } });
  const nextPage = stream.next();
  await flush();
  t.mock.timers.tick(59_999);
  await flush();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(await nextPage, { done: false, value: { ...hint, versionId: "G" } });
  const pending = stream.next();
  await stream.return(undefined);
  assert.equal((await pending).done, true);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => !call.url.pathname.endsWith("/stream")));
});

test("watchFeed retries a temporary failure and backs off when the feed stays quiet", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  let poll = 0;
  const { remote, calls } = setup(call => {
    if (call.url.pathname.endsWith("objects:index")) {
      return Response.json({ bucketId: "bucket", objects: [], feedCursor: "", hasMoreFeed: false });
    }
    poll++;
    if (poll === 2) return Response.json({}, { status: 503, headers: { "Retry-After": "180" } });
    return Response.json({ entries: poll === 3 ? [hint] : [], cursor: poll >= 3 ? "new" : "", hasMore: false });
  });
  const abort = new AbortController();
  const stream = await remote.watchFeed({ signal: abort.signal });
  const next = stream.next();
  await flush();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(59_999);
  await flush();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls.length, 3);
  t.mock.timers.tick(179_999);
  await flush();
  assert.equal(calls.length, 3);
  t.mock.timers.tick(1);
  assert.deepEqual(await next, { value: hint, done: false });
  const pending = stream.next();
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await flush();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(calls.length, 5);
  abort.abort();
  await rejected;
});

test("watchFeed polls on schedule regardless of browser events", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const page = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true });
  const browser = new EventTarget();
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "document", { value: page, configurable: true });
  Object.defineProperty(globalThis, "window", { value: browser, configurable: true });
  t.after(() => {
    if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor);
    else delete globalThis.document;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else delete globalThis.window;
  });

  let polls = 0;
  const { remote, calls } = setup(call => {
    if (call.url.pathname.endsWith("objects:index")) {
      return Response.json({ bucketId: "bucket", objects: [], feedCursor: "baseline", hasMoreFeed: false });
    }
    polls++;
    return Response.json(polls === 1
      ? { entries: [], cursor: "baseline", hasMore: false }
      : { entries: [hint], cursor: "changed", hasMore: false });
  });
  const feed = await remote.watchFeed();
  t.after(() => feed.return(undefined));
  const next = feed.next();
  await flush();
  assert.equal(calls.length, 2);

  t.mock.timers.tick(59_999);
  for (const event of ["focus", "pageshow", "online"]) browser.dispatchEvent(new Event(event));
  page.dispatchEvent(new Event("visibilitychange"));
  await flush();
  assert.equal(calls.length, 2);

  t.mock.timers.tick(1);
  assert.deepEqual(await next, { value: hint, done: false });
  assert.equal(calls.length, 3);
  const waiting = feed.next();
  await flush();
  await feed.return(undefined);
  assert.equal((await waiting).done, true);
  t.mock.timers.tick(60_000);
  assert.equal(calls.length, 3);
});
