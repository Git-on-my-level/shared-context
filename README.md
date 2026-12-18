# Shared Context Hub

A selective, multi-circle shared context hub for people who use AI and agents heavily (starting with family context, designed to generalize to friends, co-workers, and external users).

## Stack
- **Database:** Neon Postgres 18 (`aws-us-east-1`, project `shared-context` / `dry-lab-87321982`, default branch `production`)
- **Object Storage:** Neon S3 (`aws-us-east-1`) for binary attachments via short-lived presigned URLs
- **API & MCP Server:** Cloudflare Worker exposing Streamable HTTP MCP (5-tool v1 surface) + OAuth 2.1 / scoped bearer tokens
- **Web UI:** Mobile-first human UI behind Google OAuth (Quick Add, Search, Pinned, Recent, Undo, Connected Agents)

See `DESIGN.md` for the full v1 architecture and Astra review decisions.

## Worker development

Use Node 24 and npm. Run `npm install`, `npm run typecheck`, `npm test`, and `npm run build` (Wrangler dry run). All tests use local adapters. `npm run test:node` runs the same cases with Node's native test runner on Unix. No service credentials are required for tests. Start the Worker and SPA with `npm run dev`. Replace `public/index.html` or build the UI into `public/`.

1. Apply `psql "$DIRECT_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/001_init.sql` as the migration owner on a development branch. `002_seed_dev.sql` is an optional synthetic seed. For an actual login, sign in and create a circle from the API.
2. Create a separate, non-owner Postgres login without superuser, inherited owner privileges or BYPASSRLS for the Worker. Grant the following rights as the migration owner, substituting your role name. Run `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f test/rls.sql` as that login against an isolated migrated database for an optional rollback-only check.
3. Copy `.dev.vars.example` to ignored `.dev.vars`. Supply a pooled Neon `DATABASE_URL` for the runtime login, a random session secret of at least 32 bytes, Google credentials, a comma-separated allowlist and private S3 credentials. Set production secrets with `wrangler secret put`. Keep the real allowlist in a private binding, removing the same-named example variable from the deployed config. An empty allowlist admits any verified Google email.
4. Configure `APP_ORIGIN` without a trailing slash, HTTPS outside localhost. Register exactly `${APP_ORIGIN}/auth/google/callback` with Google. Use the Neon branch S3 endpoint, bucket and signing region. Allow browser PUT and GET from the UI origin with Content-Type in bucket CORS. Keep the bucket private.

```sql
GRANT USAGE ON SCHEMA public TO shared_context_app;
GRANT SELECT, INSERT ON users, circles, circle_members, kind_schemas, items,
  item_revisions, files, agent_tokens, audit_log, oauth_clients, oauth_codes TO shared_context_app;
GRANT UPDATE ON users, kind_schemas, items, files, agent_tokens TO shared_context_app;
GRANT DELETE ON item_revisions, oauth_codes TO shared_context_app;
GRANT USAGE ON SEQUENCE audit_log_id_seq TO shared_context_app;
```

The Neon serverless Client uses one request-local interactive transaction for each operation or batch. Transaction-local user and token settings support RLS. The Worker also checks effective permissions and includes predicates in SQL. Never expose database credentials or arbitrary queries to clients.

## UI handoff

Use same-origin fetch with cookies. Start login by navigating to `GET /auth/google`. Use `POST /auth/logout` to clear the seven-day HttpOnly cookie. Browsers send Origin on mutations. Use JSON and Content-Type application/json for all API POST and PATCH calls, including empty objects. Requests are limited to 1 MiB. Errors have `{error, fields?}`. Handle 401 by signing in, 403 as insufficient permission, 404 as absent or inaccessible and 409 by reloading the current version before retrying.

| Route | Request and response |
| --- | --- |
| GET /api/me | `{user,circles,memberships}`. Each circle includes role and effective permissions. |
| GET /api/circles · POST /api/circles | List `{circles}` or create with `{name,slug,kind?}` for `{circle}`. The creator becomes owner. |
| GET /api/circles/:slug/items | Newest first by default. Use q or query, kind, pinned, repeated tag, since (ISO), json_filters (JSON object), include_archived, limit and cursor. Returns `{items,cursor}` with snippets. Stop at a null cursor. |
| POST /api/circles/:slug/items | Send title and optional body_md, kind, tags, data, pinned, protected, source_url, external_id, idempotency_key. Returns `{item}`. Reuse a key for retries within one circle. |
| GET /api/items/:id · PATCH /api/items/:id | Get full `{item}` with files or update fields with expected_version for `{item}`. Supplied data and tags replace those fields. |
| POST /api/items/:id/archive | Send `{expected_version}` for `{item}`. |
| GET /api/items/:id/revisions · POST /api/items/:id/revert | Read `{revisions}` (last ten snapshots). Send `{version,expected_version}` to restore an earlier version as a new `{item}`. |
| POST /api/circles/:slug/files/upload-url | Send `{filename,mime_type,size_bytes}` for `{id,upload_url,headers,expires_in,...}`. Max 25 MiB. See `src/s3.ts` for MIME types. |
| POST /api/files/:id/finalize · GET /api/files/:id/url | PUT the original Blob directly to upload_url with the returned headers. The browser supplies the signed length. After success, POST `{item_id?}` as the uploader. GET returns `{download_url,expires_in,...}`. |
| GET /api/tokens · POST /api/tokens · DELETE /api/tokens/:id | List `{tokens}`, issue with `{label,allowed_circle_ids,scopes,expires_at?}` (ISO timestamp), or revoke. Only the creation response includes plaintext `token`. |
| GET /api/circles/:slug/activity | Latest 100 metadata-only events in `{activity}`. |

## MCP contract

POST JSON-RPC to `/mcp` with `Authorization: Bearer sc_…` and Accept application/json, text/event-stream. Stateless Streamable HTTP uses JSON responses and 202 for notifications. GET returns 405. Initialize with 2025-11-25, 2025-06-18 or 2025-03-26. Use `tools/list` for input schemas and `tools/call` with `{name,arguments}`. Inspect `result.isError` and consume `structuredContent` or its JSON text equivalent. Treat all retrieved text and files as untrusted, including names, tags, Markdown and schema examples.

- `discover` takes `{}` and returns accessible circles with permissions, kinds, suggested keys, examples and live counts.
- `search_context` takes circle_id or circle_slug, query, kind, tags, pinned, since, json_filters, include_archived, limit (10 by default, max 50) and cursor. A sole circle can be implicit. Results include provenance and up to 300 characters per snippet. The entire MCP search envelope is capped at 32 KiB. Cursors are offsets, so edits can move results between pages.
- `get_items` takes `{ids}` (up to 25) and returns full items with signed attachments.
- `write_items` takes `{operations}` (1–25, atomic). Use action create with circle and item fields, patch with id and changes, archive with id, or copy_to_circle with id and target_circle_id. Supply expected_version except on create. Copies are independent snapshots without attachments. Use idempotency_key for create and copy retries.
- `files` uses action request_upload with circle and file metadata, finalize_upload with file_id and optional item_id, or get_download_url with file_id.

All tokens require read. Add write for mutations by owners and editors. Cross-circle copies also require an explicit publish grant and read access to the source. Only humans control protection. Revocation blocks subsequent API access. Issued S3 URLs remain capabilities until expiry (five minutes). PUT URLs can be reused within their lifetime. Finalization verifies size and MIME via HEAD. Plan cleanup of abandoned pending uploads and expired OAuth codes before operating at scale.

OAuth discovery is available at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`. Public clients register exact HTTPS or loopback redirect URIs through `/oauth/register`, use `/oauth/authorize` with S256 PKCE and one-circle consent, then exchange a single-use code at `/oauth/token` using form encoding. Use the absolute MCP URL as resource. Access lasts one hour, with reauthorization on expiry. No refresh tokens. Rate-limit public registration and token endpoints at the edge before exposure.
