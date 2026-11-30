import type { BucketKeys } from "../bucket/keys.ts";

export type AuthCapability = BucketGrant["capabilities"][number];

export type InstanceAuthContext = {
  v: 1;
  mfid: string;
  resourceId: string;
  remoteResourceId?: string;
  resourceApiUrl?: string;
  instanceId: string;
  requestId: string;
  authorizedAt: string;
  bucketAccessGrant?: BucketGrant;
};

export type BucketAccess = {
  mfid: string;
  instanceId: string;
  bucketId: string;
  resourceId: string;
  resourceApiUrl?: string;
  capabilities: AuthCapability[];
  grantRecordId: string;
  keys: BucketKeys;
};

export type AuthCallbackResult = {
  requestId: string;
  state: string;
  result: "approved" | "denied" | "error";
  resourceId?: string;
  error?: string;
  errorDescription?: string;
};

/** An issued bucket authorization and the bucket key wrapped for its target device.
 * @public
 */
export type BucketGrant = {
  v: 1;
  grantRecordId: string;
  mfid: string;
  resourceId: string;
  instanceId: string;
  issuedAt: string;
  keyId: string;
  capabilities: ("read" | "write")[];
  envelope: {
    kind: "bucket-key";
    bucketId: string;
    keyId: string;
    targetInstanceId: string;
    targetWrappingPublicJwk: JsonWebKey;
    ephemeralPublicJwk: JsonWebKey;
    wrapAlg: "ECDH-HKDF-SHA-256/AES-GCM-256";
    salt: string;
    iv: string;
    aad: string;
    ciphertext: string;
  };
};
