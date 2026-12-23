import { ClientError } from "../errors.ts";
import { createBucketClient, type RemoteBucketClient } from "./bucket.ts";
import { createHttpRequest, isRecord, requireString, type RemoteRequest } from "./http.ts";

export type RemoteClientOptions = {
  apiBase: string;
  mfid: string;
  bucketId: string;
  getCredential(forceRefresh?: boolean): { token: string } | Promise<{ token: string }>;
  fetch?: typeof globalThis.fetch;
};

export type RemoteClient = {
  getBucket(): RemoteBucketClient;
  fetch(path: string, init?: RequestInit): Promise<Response>;
};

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

  const base = new URL("/v1/api/", options.apiBase);
  const send = options.fetch ?? globalThis.fetch.bind(globalThis);
  const authorized = async (url: string, init: RequestInit, forceRefresh: boolean) => {
    const credential = await getCredential(forceRefresh);
    requireString(credential?.token, "token");
    init.signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${credential.token}`);
    try { return await send(url, { ...init, headers }); }
    catch (cause) {
      init.signal?.throwIfAborted();
      throw new ClientError("NETWORK_ERROR", "Network request failed", { retryable: true, cause });
    }
  };
  const fetchApi = async (path: unknown, input: RequestInit = {}): Promise<Response> => {
    if (typeof path !== "string" || !path || /^[/?]|^[a-z][a-z\d+.-]*:|[\s\\#]/i.test(path)) {
      throw new ClientError("INVALID_INPUT", "path must be relative to the API base");
    }
    const url = new URL(path, base);
    if (url.origin !== base.origin || url.pathname === base.pathname || !url.pathname.startsWith(base.pathname)) {
      throw new ClientError("INVALID_INPUT", "path must stay within the API base");
    }
    if (!isRecord(input as unknown)) throw new ClientError("INVALID_INPUT", "init must be RequestInit");
    const init: RequestInit = { ...input };
    if (typeof ReadableStream !== "undefined" && init.body instanceof ReadableStream) {
      throw new ClientError("INVALID_INPUT", "init must be RequestInit without a streaming body");
    }
    if (init.mode !== undefined && init.mode !== "cors") throw new ClientError("INVALID_INPUT", "mode must be omitted or cors");
    let snapshot: Request;
    try { snapshot = new Request(url.href, { ...init, credentials: "omit", redirect: "error" }); }
    catch (cause) { throw new ClientError("INVALID_INPUT", "init must be a valid RequestInit", { cause }); }
    init.signal?.throwIfAborted();
    const body = snapshot.body ? new Uint8Array(await snapshot.arrayBuffer()) : undefined;
    init.signal?.throwIfAborted();
    const fixed: RequestInit = { ...init, method: snapshot.method, headers: snapshot.headers, body, credentials: "omit", redirect: "error" };
    const response = await authorized(url.href, fixed, false);
    if (response.status !== 401) return response;
    void response.body?.cancel().catch(() => {});
    return authorized(url.href, fixed, true);
  };

  const bucket = createBucketClient(request, bucketId);
  return { getBucket: () => bucket, fetch: fetchApi };
}
