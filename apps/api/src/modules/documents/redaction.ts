import type { UserTx } from '../../db/withUser.js';

export type RedactionReason = 'source_deleted' | 'source_replaced';

export function redactionNotice(reason: RedactionReason, title: string): string {
  return reason === 'source_replaced'
    ? `This answer cited an earlier version of '${title}' that has since been replaced. Ask again to get an answer from the current version.`
    : `This answer cited '${title}', which has since been deleted.`;
}

/**
 * Redacts every assistant message that cites any of `versionIds` (PLAN.md §11, D10): the content
 * becomes the notice, the outcome `redacted`, missing items and retrieval metadata are cleared,
 * and ALL citations of those messages are deleted. The user's questions are kept.
 *
 * Citations reference chunks and versions with NO ACTION, so this must run before the cited
 * chunks or versions are deleted; the database rejects the deletion otherwise.
 * Returns the number of messages redacted.
 */
export async function redactMessagesCitingVersions(
  tx: UserTx,
  versionIds: readonly string[],
  reason: RedactionReason,
  title: string,
): Promise<number> {
  if (versionIds.length === 0) return 0;
  const { rows } = await tx.client.query<{ id: string }>(
    `WITH citing AS (
       SELECT DISTINCT message_id FROM public.citations
        WHERE user_id = $1 AND version_id = ANY ($2::uuid[])
     ),
     redacted AS (
       UPDATE public.messages m
          SET content = $3, outcome = 'redacted', redaction_reason = $4,
              missing_info = '{}', retrieval_meta = NULL, removed_claims_count = 0
         FROM citing
        WHERE m.id = citing.message_id AND m.user_id = $1
       RETURNING m.id
     )
     SELECT id FROM redacted`,
    [tx.userId, versionIds, redactionNotice(reason, title), reason],
  );
  if (rows.length > 0) {
    await tx.client.query(
      'DELETE FROM public.citations WHERE user_id = $1 AND message_id = ANY ($2::uuid[])',
      [tx.userId, rows.map((r) => r.id)],
    );
  }
  return rows.length;
}
