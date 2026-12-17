# Shared Context Hub — architecture recommendation

**Keep the stack. Keep the fixed schema. Keep SQL as a first-class capability. Rethink the security boundary around it.**

The core product insight is that agents can interpret and manipulate semi-structured information remarkably well. Your job is to provide durable storage, discoverability, permissions, and recoverability. Let agents figure out the application-specific semantics.

## 1. SQL vs. tools

The strawman is roughly 85% right. I'd make three changes.

**First, treat arbitrary SQL as a separate privilege.** Your proposed RLS architecture has a fundamental problem. PostgreSQL's read-only transactions still permit changes to configuration settings. An authorization policy that trusts a mutable session variable cannot independently guarantee isolation when the caller controls arbitrary SQL. Table owners also normally bypass RLS. [PostgreSQL transaction semantics](https://www.postgresql.org/docs/18/sql-set-transaction.html) · [Configuration functions](https://www.postgresql.org/docs/18/functions-admin.html) · [RLS](https://www.postgresql.org/docs/18/ddl-rowsecurity.html)

For v1, expose a constrained SQL dialect over a logical `items` and `files` schema. Parse into an AST, allowlist supported expressions and functions, and compile into parameterized queries with server-controlled circle restrictions. Keep RLS underneath as defense in depth. If implementing this properly exceeds the weekend budget, ship structured filtering first.

**Second, introduce soft schemas.** JSONB solves table sprawl while introducing semantic sprawl. Agents will independently invent `price`, `cost`, `amount_usd`, and `total`.

Maintain a small, optional, circle-specific kind registry containing suggested keys, types, descriptions, and examples. Agents can discover and extend conventions without DDL. Promote fields into relational columns when they need constraints, frequent sorting, or joins.

**Third, change the MCP surface slightly.**

| Tool | Purpose |
|---|---|
| `discover` | Circles, permissions, kinds, key conventions |
| `search_context` | Ranked snippets, filters, recency |
| `query_sql` | Flexible analytical reads and aggregation |
| `get_items` | Batch hydration of selected IDs |
| `write_items` | Batch create, patch, archive |
| `files` | Upload, finalize, download |

Fold recent changes into search. Keep tool descriptions stable and compact. Inject the fixed schema, fetch dynamic conventions on demand.

Skip per-circle views, graph databases, filesystem abstractions, and D1. None solves a pressing problem here.

## 2. Storage, latency, and tokens

**Your first bottleneck will probably be retrieval quality and wasted model context.**

- **Connections.** Start with Neon's HTTP serverless driver and batch authorization context plus operations into one transaction. PgBouncer uses transaction pooling, so never rely on persistent session state. Neon typically wakes within a few hundred milliseconds after five idle minutes. Skip keepalives. Defer Hyperdrive until measured latency warrants it, and disable its default query caching for permission-sensitive reads. [Neon driver](https://neon.com/docs/serverless/serverless-driver) · [Pooling](https://neon.com/docs/connect/connection-pooling) · [Cold starts](https://neon.com/docs/introduction/scale-to-zero) · [Hyperdrive caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/)
- **Indexes.** Start with active-item partial indexes on `(circle_id, updated_at DESC)` and `(circle_id, kind)`, plus full-text GIN. Defer JSONB GIN until actual queries justify it. `jsonb_path_ops` supports containment but lacks key-existence support. [PostgreSQL JSON indexing](https://www.postgresql.org/docs/18/datatype-json.html)
- **Revisions.** Keep full snapshots initially. At 10,000 items averaging 4 KB with five historical copies, you're already around 240 MB before indexes and overhead. Retain the latest ten revisions plus selected older checkpoints. Keep audit records metadata-only.
- **Retrieval.** Default to ten results with titles, provenance, IDs and short snippets. Cap responses by serialized bytes as well as rows. Support explicit projections and pagination. Never return attachment bytes through MCP by default.
- **Search.** Weighted title, tags and body full-text search plus exact matching for names and confirmation numbers. Add embeddings when real queries demonstrate semantic recall failures. A 1,536-dimensional float32 embedding alone costs roughly 6 KB per item before indexing.

## 3. The four architectural decisions

| Decision | Recommendation |
|---|---|
| Sharing | One owning circle per item. Explicit copy-to-circle initially. |
| Write trust | Direct agent writes for ordinary items. Human-controlled protection for important records. |
| Authentication | OAuth 2.1 plus optional scoped personal tokens. |
| Prompt injection | Treat every retrieved item and attachment as untrusted content. |

**Sharing.** A circle is the authorization boundary. Copying a wedding itinerary into a friends circle creates an independent snapshot with provenance. Later, introduce explicit read-only grants for genuinely live sharing. Field-level visibility creates complexity across search, revisions, exports, and attachments that I would avoid indefinitely.

**Writes.** Separate `pinned` from `protected`. Require `expected_version` on updates and idempotency keys on creates. Record both the human principal and acting agent. Protected changes require human approval. Avoid universal proposals because they make everyday capture tedious.

**Auth.** Effective permissions should always be the intersection of current membership, agent grants, and requested operation. Revocation must work immediately. Google login establishes human identity. MCP authorization is a separate concern. ChatGPT requires OAuth for authenticated integrations, while Claude and Codex also support bearer credentials. Use [Cloudflare's Workers OAuth Provider](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/). Verify Grok Bot compatibility separately. [ChatGPT](https://developers.openai.com/plugins/build/auth) · [Claude](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) · [Codex](https://developers.openai.com/codex/config-reference/)

**Prompt injection.** Label provenance consistently. Default agents to one active circle. Require explicit approval for cross-circle publication, external communication, and destructive actions. Never let retrieved text grant additional authority. The hub cannot control unrelated tools available to the host assistant, so client-side approval remains essential. [OpenAI MCP safety guidance](https://developers.openai.com/api/docs/guides/tools-connectors-mcp)

## 4. What I'd actually build this weekend

**Day 1 — Make it useful to Huong.**

- Google login, one seeded family circle, membership and RLS.
- Mobile-first interface with Quick Add, Search, Pinned, Recent, and Undo.
- Markdown items, JSONB, revisions, optimistic concurrency.
- Private Neon S3 uploads with short-lived presigned URLs, upload verification, and orphan cleanup. [Neon S3 compatibility](https://neon.com/docs/storage/s3-compatibility)

**Day 2 — Make it useful to agents.**

- Streamable HTTP MCP with discovery, search, batch reads and writes.
- OAuth integration and scoped tokens.
- Test isolation using a second synthetic circle, membership revocation, concurrent edits, and attachment permissions.
- Establish archive, permanent deletion, and revision-retention behavior.

**Defer** generalized SQL execution if necessary, invitations UI, embeddings, live sharing, bidirectional sync, and elaborate templates. Start Obsidian, Drive, and Omi integration with one-way imports carrying stable external IDs and source links.

My success criterion is simple. Huong saves a wedding receipt from her phone in ten seconds. Tomorrow, David asks a different assistant how much they've committed to wedding vendors and gets an accurate, source-linked answer in one or two tool calls.

**Optimize for that loop first.** It will teach you more about the eventual product than another week designing abstractions.
---

## Finalized v1 Scope Decisions (2026-12-16)
- **MCP surface for v1: Regular 5-tool MCP only (no raw SQL tool in v1).**
  1. `discover` — circles, permissions, active `kind` registry, suggested JSONB keys/examples
  2. `search_context` — weighted full-text search + structured filters (`circle`, `kind`, `tags`, `since`, `json_filters`, `limit`, `cursor`) returning concise snippets, provenance, and IDs
  3. `get_items` — batch hydrate selected item IDs + presigned Neon S3 download URLs for attachments
  4. `write_items` — batch create / patch / archive with `expected_version` optimistic concurrency, idempotency keys, and protection on `protected = true` items
  5. `files` — request presigned Neon S3 PUT URL, finalize upload metadata, get presigned GET URL
- **No GitHub Actions CI** while private. All verification runs locally (`npm test` / `vitest`, `tsc --noEmit`).
- **Two-stage v1 build:**
  1. **Foundation (Codex Astra Cloud):** Repo scaffold (TypeScript + Cloudflare Worker + Wrangler config), Neon Postgres 18 SQL migrations (`users`, `circles`, `circle_members`, `kind_schemas`, `items`, `item_revisions`, `files`, `agent_tokens`, `audit_log`, RLS policies + partial/FTS indexes), Neon S3 presigned URL helper, 5-tool Streamable HTTP MCP server, OAuth 2.1 + scoped bearer token auth layer, and comprehensive unit/integration tests covering circle isolation, membership revocation, concurrency, and protected writes.
  2. **Human UI (Claude Opus Cloud):** Delightfully simple, mobile-first web UI on top of the Worker API (Google OAuth login, Quick Add + photo/receipt upload to Neon S3, Search, Pinned, Recent, Revision Undo, and Connected Agents token manager).
