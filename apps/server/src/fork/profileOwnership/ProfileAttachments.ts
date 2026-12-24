import { ATTACHMENT_UPLOAD_URL_TTL_MS } from "@t3tools/contracts/assets";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";

const UPLOAD_LIFETIME = 24 * 60 * 60 * 1000 + ATTACHMENT_UPLOAD_URL_TTL_MS;

export const make = Effect.fn("ProfileAttachments.make")(function* (
  sql: SqlClient.SqlClient,
  owners: ReadonlyMap<string, string>,
) {
  // Draft uploads can be retried after reconnecting, before a thread even exists.
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_profile_draft_attachments (
      attachment_id TEXT PRIMARY KEY NOT NULL,
      profile_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  let lastSweep = yield* Clock.currentTimeMillis;
  yield* sql`DELETE FROM fork_profile_draft_attachments WHERE expires_at <= ${lastSweep}`;
  const rows = yield* sql<{ attachment_id: string; profile_id: string; expires_at: number }>`
    SELECT attachment_id, profile_id, expires_at FROM fork_profile_draft_attachments
  `;
  const drafts = new Map(rows.map((row) => [row.attachment_id, row]));
  const recordUpload = Effect.fn("ProfileAttachments.recordUpload")(function* (
    profileId: string,
    id: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (now - lastSweep > 60 * 60 * 1000) {
      yield* sql`DELETE FROM fork_profile_draft_attachments WHERE expires_at <= ${now}`.pipe(
        Effect.orDie,
      );
      for (const [key, draft] of drafts) {
        if (draft.expires_at <= now) drafts.delete(key);
      }
      lastSweep = now;
    }
    const expires = now + UPLOAD_LIFETIME;
    const saved = yield* sql`
      INSERT INTO fork_profile_draft_attachments (attachment_id, profile_id, expires_at)
      VALUES (${id}, ${profileId}, ${expires})
      ON CONFLICT(attachment_id) DO UPDATE SET expires_at = excluded.expires_at
      WHERE profile_id = excluded.profile_id
      RETURNING attachment_id
    `.pipe(Effect.orDie);
    if (saved.length > 0)
      drafts.set(id, { attachment_id: id, profile_id: profileId, expires_at: expires });
  });
  // Thread IDs are normalized and truncated in file names. An ambiguous segment
  // must never let a newly created thread expose another profile's files.
  let segments: Map<string, string | null> | undefined;
  const indexThread = (id: string, owner: string) => {
    if (!segments) return;
    const segment = toSafeThreadAttachmentSegment(id);
    if (!segment) return;
    const existing = segments.get(segment);
    segments.set(segment, existing === undefined || existing === owner ? owner : null);
  };
  const canReadAttachment = (profileId: string, id: string) => {
    const segment = parseThreadSegmentFromAttachmentId(id);
    if (!segment) return false;
    if (!segments) {
      segments = new Map();
      for (const [thread, owner] of owners) indexThread(thread, owner);
    }
    const owner = segments.get(segment);
    return owner === undefined ? drafts.get(id)?.profile_id === profileId : owner === profileId;
  };
  return { indexThread, canReadAttachment, recordUpload };
});
