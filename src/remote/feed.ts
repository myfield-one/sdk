import { ClientError } from "../errors.ts";
import { isRecord } from "./http.ts";

/** An object/version notification that prompts feed catch-up, not an object payload.
 * @public
 */
export type FeedHint = { objectId: string; versionId: string };

export function isFeedHint(value: unknown): value is FeedHint {
  return isRecord(value) && typeof value.objectId === "string" && value.objectId.length > 0
    && typeof value.versionId === "string" && value.versionId.length > 0;
}

export async function watchFeedUnavailable(): Promise<AsyncGenerator<FeedHint>> {
  throw new ClientError("FEED_TRANSPORT_UNAVAILABLE", "Use HTTP to check for remote changes with this SDK version");
}
