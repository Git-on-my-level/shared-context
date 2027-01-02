import type { Hono } from 'hono';
import type { Bindings } from '../auth.ts';
import { jsonBytes, LIST_BYTES } from '../bounds.ts';
import { listFiles } from '../context.ts';
import { read, readSnapshot, RETURNING_ROWS, truncationHint } from '../engine.ts';
import { browse } from '../browse.ts';
import * as z from 'zod';
import { ttl } from '../s3.ts';
import { commit, search, circleKey, check, fileAction, fileList, found, id, queryBatch, singleQuery, type FileRow } from '../model.ts';
import { route, uploadInput, viaToken, either } from './routes.ts';
import { memberCircle, readableCircle } from './access.ts';
import { sqlError } from '../sql-errors.ts';

const fileListQuery = fileList.extend({
  limit: z.preprocess((raw) => raw === undefined ? raw : Number(raw), fileList.shape.limit),
  offset: z.preprocess((raw) => raw === undefined ? raw : Number(raw), fileList.shape.offset),
});
const circleQuery = singleQuery.omit({ circle: true, circles: true });
const circleQueries = z.strictObject({ queries: queryBatch, max_cell_bytes: singleQuery.shape.max_cell_bytes });
const circleCommit = commit.omit({ circle: true });

export function dataRoutes(app: Hono<Bindings>) {
  app.get('/api/circles/:slug/files', either(
    viaToken((hub, c) => hub.files({
      action: 'list', circle: circleKey.parse(c.req.param('slug')), ...fileListQuery.parse(c.req.query()),
    })),
    route(async (c, db, p) => {
      const input = fileListQuery.parse(c.req.query());
      return listFiles(db, c.var.s3, await readableCircle(c, db, p), input);
    }),
  ));
  // People open files their agents stored. Agents use the files tool's get_download_url.
  app.get('/api/circles/:slug/files/:fileId/download', route(async (c, db, p) => {
    const circle = await readableCircle(c, db, p);
    const [row] = await db.query<Pick<FileRow, 's3_key' | 'filename' | 'mime_type' | 'size_bytes' | 'status'>>(
      "SELECT s3_key,filename,mime_type,size_bytes::int,status FROM files WHERE id=$1 AND circle_id=$2 AND status<>'deleted'",
      [id.parse(c.req.param('fileId')), circle.id]);
    const { s3_key, status, ...file } = found(row);
    check(status === 'ready', 409, 'File is not ready');
    return { file_id: c.req.param('fileId'), ...file, download_url: await c.var.s3.get(s3_key), expires_in: ttl };
  }, 200, true));
  app.post('/api/circles/:slug/files', viaToken(async (hub, c) => {
    const input = fileAction.parse(await uploadInput(c));
    check(input.action === 'request_upload' || input.action === 'finalize_upload' || input.action === 'get_download_url', 400,
      'Expected request_upload, finalize_upload or get_download_url');
    return hub.files(input);
  }, { upload: true }));
  app.post('/api/search', viaToken(async (hub, c) => hub.search(search.parse(await c.req.json())), { readOnly: true }));
  app.post('/api/circles/:slug/query', either(
    viaToken(async (hub, c) => hub.query({
      ...circleQuery.parse(await c.req.json()), circle: circleKey.parse(c.req.param('slug')),
    }), { readOnly: true }),
    route(async (c, db, p) => {
      const { sql, params, max_cell_bytes } = circleQuery.parse(await c.req.json());
      // The whole serialized response must fit inside LIST_BYTES (32 KiB). Allow for the keys the
      // route adds on top of read()'s own rows/truncated/truncated_by/returned/matched_at_least so two
      // large cells totaling just under 32 KiB cannot push the final JSON over the envelope.
      const maxCount = RETURNING_ROWS + 1;
      const envelopeOverhead = jsonBytes({ untrusted_content: true, head: Number.MAX_SAFE_INTEGER,
        rows: [], truncated: true, truncated_by: 'bytes', returned: RETURNING_ROWS, matched_at_least: maxCount,
        hint: truncationHint('bytes'),
        expired_rows: { count: RETURNING_ROWS, column: 'expires_at', indices: Array(RETURNING_ROWS).fill(RETURNING_ROWS) } });
      const byteBudget = Math.max(2, LIST_BYTES - envelopeOverhead);
      return { ...await read(db.query, p, [await readableCircle(c, db, p)], false, sql, params, max_cell_bytes,
        { byteBudget }), untrusted_content: true };
    }, 200, true),
  ));
  const runQueries = viaToken(async (hub, c) => hub.query({
    ...circleQueries.parse(await c.req.json()), circle: circleKey.parse(c.req.param('slug')),
  }), { readOnly: readSnapshot });
  app.post('/api/circles/:slug/queries', async (c) => {
    try {
      return await runQueries(c);
    } catch (error) {
      // The caller wrote this SQL, so show Postgres' message and which query failed.
      const sql = sqlError(error);
      if (!sql) throw error;
      const { status, ...body } = sql;
      return c.json({ ...body, ...(error instanceof Error && 'statement' in error ? { statement: error.statement } : {}) }, status);
    }
  });
  // Rows are for circle members only. Workspace admins outside the circle get 403, as on the other data routes.
  app.get('/api/circles/:slug/relations/:relation', route(async (c, db, p) =>
    browse(db, p, await memberCircle(c, db, p), c.req.param('relation'), c.req.query()),
  200, true));
  app.post('/api/circles/:slug/commit', viaToken(async (hub, c) => hub.commit({
    ...circleCommit.parse(await c.req.json()), circle: circleKey.parse(c.req.param('slug')),
  })));
}
