import type { Hono } from 'hono';
import type { Bindings } from '../auth.ts';
import { clipText, jsonBytes, largestFit, LIST_BYTES } from '../bounds.ts';
import { firstKeyword, splitStatementTexts } from '../sql-guard.ts';
import { queueCommitWebhooks } from '../webhooks.ts';
import { restoreTrashItem } from '../engine.ts';
import { check, found, id } from '../model.ts';
import { route } from './routes.ts';
import { circleAccess, reader } from './access.ts';

const DDL_STATEMENT_LIMIT = 400;
const DDL_STATEMENTS_PER_COMMIT = 20;
const DDL_KEYWORDS = new Set(['create', 'alter', 'drop', 'comment']);

type DdlFeedCommit = {
  id: string; head: number | string; message: string; author: string;
  created_at: string | Date; sql_text: string;
};
type DdlFeedTrashRow = {
  id: string; kind: string; original_table: string; current_table: string;
  original_column: string | null; commit_id: string; created_at: string | Date; expires_at: string | Date;
};
type DdlFeedInfo = { slug: string; workspace_slug: string; allow_agent_ddl: boolean };

// Pick the DDL-looking statements from one commit's sql_text, preserving each statement's source
// text (one-lined and clipped). A trash restore marker (`-- restore trash <uuid>`) is treated as
// one virtual statement so the feed shows it alongside real DDL, but ONLY when the sql_text
// contains no other real statements: a leading `-- restore trash x` comment must NEVER let a DML
// batch like `-- restore trash x\nINSERT INTO ...` publish unsplit DML as DDL.
function ddlStatementsOf(sqlText: string): string[] {
  if (!sqlText) return [];
  const pieces = splitStatementTexts(sqlText);
  const out: string[] = [];
  let hasRealStatement = false;
  for (const piece of pieces) {
    const keyword = firstKeyword(piece);
    // Comment-only or whitespace-only pieces don't count as real statements.
    if (!keyword) continue;
    hasRealStatement = true;
    if (!DDL_KEYWORDS.has(keyword)) continue;
    const flattened = piece.replace(/[\s\r\n]+/g, ' ').trim();
    if (flattened) out.push(flattened);
  }
  // The restore-trash marker is a synthetic DDL label ONLY when the sql_text has no other real
  // statement — the commit carries just the `-- restore trash <uuid>` comment, and the actual
  // restore work is executed through the engine's structured restore path, not as sql_text.
  if (out.length === 0 && !hasRealStatement && /^\s*-- restore trash /i.test(sqlText)) {
    const line = sqlText.replace(/[\s\r\n]+/g, ' ').trim();
    if (line) out.push(line);
  }
  return out;
}

function buildDdlFeed(info: DdlFeedInfo, commits: DdlFeedCommit[], trash: DdlFeedTrashRow[], trashOverflow = false) {
  // Keep every statement string clipped to a bounded size so one 1 MiB DDL blob cannot flood the
  // response. Final envelope is bounded below with largestFit.
  const allCommits = commits
    .map((row) => {
      const statements = ddlStatementsOf(row.sql_text)
        .slice(0, DDL_STATEMENTS_PER_COMMIT)
        .map((s) => {
          const clipped = clipText(s, DDL_STATEMENT_LIMIT);
          return clipped !== s ? clipped + '…' : clipped;
        });
      if (!statements.length) return null;
      return {
        id: row.id,
        head: Number(row.head),
        message: row.message,
        author: row.author,
        created_at: new Date(row.created_at).toISOString(),
        statements,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);
  const allTrash = trash.map((row) => ({
    id: row.id,
    kind: row.kind,
    original_table: row.original_table,
    current_table: row.current_table,
    original_column: row.original_column,
    commit_id: row.commit_id,
    created_at: new Date(row.created_at).toISOString(),
    expires_at: new Date(row.expires_at).toISOString(),
  }));
  const envelope = {
    circle: info.slug,
    workspace_slug: info.workspace_slug,
    allow_agent_ddl: !!info.allow_agent_ddl,
  };
  // Keep the whole DDL feed response under LIST_BYTES (32 KiB). Trim commits first (newest kept),
  // then trash. truncated is true whenever either list was clipped, OR the SQL caller already
  // trimmed its trash fetch (trashOverflow) because there were more than 100 rows under the window.
  const fits = (nCommits: number, nTrash: number) =>
    jsonBytes({
      ...envelope,
      ddl_commits: allCommits.slice(0, nCommits),
      trash: allTrash.slice(0, nTrash),
      truncated: nCommits < allCommits.length || nTrash < allTrash.length || trashOverflow,
    }) <= LIST_BYTES;
  const nCommits = largestFit(allCommits.length, (n) => fits(n, allTrash.length));
  const nTrash = largestFit(allTrash.length, (n) => fits(nCommits, n));
  const truncated = nCommits < allCommits.length || nTrash < allTrash.length || trashOverflow;
  return {
    ...envelope,
    ddl_commits: allCommits.slice(0, nCommits),
    trash: allTrash.slice(0, nTrash),
    truncated,
  };
}

export function schemaRoutes(app: Hono<Bindings>) {
  // Human-only view of recent schema-change commits and all restorable trash items in one call,
  // so the web UI can show a single "schema activity" feed that pairs each drop with its restore button.
  app.get('/api/circles/:slug/ddl', route(async (c, db, p) => {
    const row = reader(await circleAccess(c, db, p));
    const info = found((await db.query<DdlFeedInfo>(
      `SELECT c.slug,c.allow_agent_ddl,w.slug AS workspace_slug FROM circles c
        JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=$1`, [row.id],
    ))[0]);
    // Fetch the raw sql_text and classify each statement in TypeScript, not with a `;\n` regexp
    // that would misclassify a semicolon inside a quoted literal. A commit lands on the feed when
    // any of its statements is DDL (CREATE/ALTER/DROP/COMMENT), or it is a trash restore marker.
    const commits = await db.query<DdlFeedCommit>(
      // Pre-select a superset of commits that MIGHT contain DDL. The TypeScript splitter below
      // classifies each statement in the batch independently; commits without a real DDL
      // statement are dropped by ddlStatementsOf().
      `SELECT id,seq AS head,message,
         coalesce(author_agent_label,author_email) AS author,
         created_at,sql_text
       FROM commits
       WHERE circle_id=$1 AND (
         (schema_changes IS NOT NULL AND (jsonb_array_length(coalesce(schema_changes->'operations','[]'::jsonb))>0
           OR (schema_changes->>'other_ddl')::boolean))
         OR sql_text ~* '(^|;|[\\r\\n]|\\*/)[[:space:]]*(create|alter|drop|comment)([[:space:]]|/\\*)'
         OR sql_text LIKE '-- restore trash %'
       )
       ORDER BY seq DESC LIMIT 50`,
      [row.id],
    );
    // Bound the trash fetch at 101 so Postgres never materializes a very large trash list: the
    // circle can accumulate thousands of trash rows over the 30-day retention window, and the
    // list is clipped again below to fit LIST_BYTES anyway. 101 is one more than the window, so we
    // can detect the overflow and set truncated = true.
    const trashRaw = await db.query<DdlFeedTrashRow>(
      `SELECT id,kind,original_table,current_table,original_column,commit_id,
         dropped_at AS created_at,expires_at
       FROM circle_trash WHERE circle_id=$1
         AND restored_at IS NULL AND purged_at IS NULL AND expires_at>now()
       ORDER BY dropped_at DESC,id LIMIT 101`, [row.id],
    );
    const trashOverflow = trashRaw.length > 100;
    const trash = trashOverflow ? trashRaw.slice(0, 100) : trashRaw;
    return buildDdlFeed(info, commits, trash, trashOverflow);
  }, 200, true));

  app.post('/api/circles/:slug/trash/:trashId/restore', route(async (c, db, p, outbox) => {
    const row = await circleAccess(c, db, p);
    check(row.role === 'owner' || row.role === 'editor', 403, 'Write access to this circle required');
    const trashId = id.parse(c.req.param('trashId'));
    const member = found((await db.memberships(p, true)).find((m) => m.id === row.id));
    // restoreTrashItem takes lockSchema -> lockActiveCircle in canonical lock order.
    const { commit, restored } = await restoreTrashItem(db.query, member, p, trashId);
    await queueCommitWebhooks(db.query, outbox, [
      { circle_id: row.id, commit_id: commit.commit_id, token_id: null, user_id: p.user.id },
    ], !!c.var.eventTransport);
    c.var.usage.commits = 1;
    return { ok: true, restored, commit_id: commit.commit_id, head: commit.head };
  }));
}
