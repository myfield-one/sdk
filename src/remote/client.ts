import { ClientError } from "../errors.ts";
import { createBucketClient, type RemoteBucketClient } from "./bucket.ts";
import { createHttpRequest, isRecord, requireString, type RemoteRequest } from "./http.ts";

export type RemoteClientOptions = {
  apiBase: string;
  mfid: string;
  bucketId: string;
  getCredential(): { token: string } | Promise<{ token: string }>;
  fetch?: typeof globalThis.fetch;
  WebSocket?: typeof globalThis.WebSocket;
  signal?: AbortSignal;
};

export type RemoteClient = { getBucket(): RemoteBucketClient };

export function createRemoteClient(options: RemoteClientOptions): RemoteClient {
  if (!isRecord(options)) throw new ClientError("INVALID_INPUT", "Client options are required");
  const httpRequest = createHttpRequest(options);
  const { mfid, bucketId, getCredential } = options;
  requireString(mfid, "mfid");
  if (typeof getCredential !== "function") throw new ClientError("INVALID_INPUT", "getCredential must be a function");

  const request: RemoteRequest = async (path, init = {}) => {
    init.signal?.throwIfAborted();
    const credential = await getCredential();
    requireString(credential?.token, "token");
    init.signal?.throwIfAborted();
    let headers: Headers;
    try {
      headers = new Headers(init.headers);
      headers.set("x-myfield-mfid", mfid);
      headers.set("authorization", `Bearer ${credential.token}`);
    } catch (cause) { throw new ClientError("INVALID_INPUT", "Invalid request headers", { cause }); }
    return httpRequest(path, { ...init, headers });
  };

  const socketBase = new URL(options.apiBase);
  socketBase.protocol = socketBase.protocol === "https:" ? "wss:" : "ws:";
  const openSocket = (path: string, protocols: string[]): WebSocket => {
    const Socket = options.WebSocket ?? globalThis.WebSocket;
    if (typeof Socket !== "function") throw new ClientError("FEED_TRANSPORT_UNAVAILABLE", "WebSocket is not available");
    const url = new URL(path, socketBase);
    try { return new Socket(url.href, protocols); }
    catch (cause) { throw new ClientError("NETWORK_ERROR", "Feed socket could not connect", { retryable: true, cause }); }
  };
  const bucket = createBucketClient(request, bucketId, { openSocket, signal: options.signal });
  return { getBucket: () => bucket };
}
