// Shared test helpers: an in-memory CAS relay standing in for the worker's
// open bucket surface, and a plain memory storage adapter.

export function createMockRelay() {
  const objects = new Map(); // wireId -> { versionId, plaintext }
  return {
    objects,
    evict(wireId) {
      objects.delete(wireId);
    },
    transport() {
      return {
        // Current-head listing (objects:index snapshot + feed tail).
        async listHeads() {
          return new Map(Array.from(objects, ([wireId, entry]) => [wireId, entry.versionId]));
        },
        async pullHead(wireId) {
          const entry = objects.get(wireId);
          if (!entry) return { found: false };
          return { found: true, versionId: entry.versionId };
        },
        async pullPayload(wireId, versionId) {
          const entry = objects.get(wireId);
          if (!entry || entry.versionId !== versionId) return { found: false };
          return { found: true, plaintext: entry.plaintext.slice() };
        },
        async push(wireId, plaintext, expectedHeadVersionId) {
          const entry = objects.get(wireId);
          const currentVersion = entry?.versionId ?? null;
          if (currentVersion !== expectedHeadVersionId) {
            return { ok: false, conflict: true, remoteVersionId: currentVersion };
          }
          const versionId = crypto.randomUUID();
          objects.set(wireId, { versionId, plaintext: plaintext.slice() });
          return { ok: true, versionId };
        },
      };
    },
  };
}

export function createMemoryStorage() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : null;
    },
    async set(key, value) {
      map.set(key, structuredClone(value));
    },
    async remove(key) {
      map.delete(key);
    },
    async keys(prefix) {
      return Array.from(map.keys()).filter((key) => key.startsWith(prefix));
    },
  };
}

// Reference-holding storage for values that may not be structured-cloneable
// in every runtime (CryptoKey in some Node versions).
export function createReferenceStorage() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async set(key, value) {
      map.set(key, value);
    },
    async remove(key) {
      map.delete(key);
    },
    async keys(prefix) {
      return Array.from(map.keys()).filter((key) => key.startsWith(prefix));
    },
  };
}

export const FEED_TICKET = `${"a".repeat(64)}.${"T".repeat(43)}`;

export function feedTicketResponse(expiresInMs = 24 * 3600_000) {
  return Response.json({
    ticket: FEED_TICKET,
    ticketExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    subscriptionExpiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  });
}

export class FakeWebSocket extends EventTarget {
  constructor(url, protocols, registry) {
    super();
    this.url = new URL(url);
    this.protocols = protocols;
    this.readyState = 0;
    this.sent = [];
    this.closeCalls = [];
    registry?.push(this);
  }
  send(data) {
    if (this.readyState !== 1) throw new Error("socket is not open");
    this.sent.push(data);
  }
  close(code, reason) {
    this.closeCalls.push({ code, reason });
    if (this.readyState < 2) this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  message(data) {
    this.dispatchEvent(new MessageEvent("message", { data: typeof data === "string" ? data : JSON.stringify(data) }));
  }
  ready() {
    this.open();
    this.message({ type: "ready", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  }
  serverClose(code, reason = "") {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

export function fakeWebSocketClass(registry) {
  return class extends FakeWebSocket {
    constructor(url, protocols) { super(url, protocols, registry); }
  };
}

export function installFakeWebSocket(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  const sockets = [];
  globalThis.WebSocket = fakeWebSocketClass(sockets);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "WebSocket", previous);
    else delete globalThis.WebSocket;
  });
  return sockets;
}
