[@myfield/sdk](index.md) / BucketGrant

# Type Alias: BucketGrant

> **BucketGrant** = `object`

An issued bucket authorization and the bucket key wrapped for its target device.

## Properties

| Property | Type |
| ------ | ------ |
| <a id="v"></a> `v` | `1` |
| <a id="grantrecordid"></a> `grantRecordId` | `string` |
| <a id="mfid"></a> `mfid` | `string` |
| <a id="resourceid"></a> `resourceId` | `string` |
| <a id="instanceid"></a> `instanceId` | `string` |
| <a id="issuedat"></a> `issuedAt` | `string` |
| <a id="keyid"></a> `keyId` | `string` |
| <a id="capabilities"></a> `capabilities` | (`"read"` \| `"write"`)[] |
| <a id="envelope"></a> `envelope` | `object` |
| `envelope.kind` | `"bucket-key"` |
| `envelope.bucketId` | `string` |
| `envelope.keyId` | `string` |
| `envelope.targetInstanceId` | `string` |
| `envelope.targetWrappingPublicJwk` | `JsonWebKey` |
| `envelope.ephemeralPublicJwk` | `JsonWebKey` |
| `envelope.wrapAlg` | `"ECDH-HKDF-SHA-256/AES-GCM-256"` |
| `envelope.salt` | `string` |
| `envelope.iv` | `string` |
| `envelope.aad` | `string` |
| `envelope.ciphertext` | `string` |
