# Shared Context

- **Keep the human experience simple.** The web viewer covers workspaces, circles, permissions, the visual storage and freshness radar, a read-only page-by-page viewer for a circle’s tables and views, and a one-click schema lock (`allow_agent_ddl`). Those last two are deliberate exceptions, so keep them minimal: no SQL input, row editing, filters or other schema controls. Let agents infer the environment and handle complexity. Avoid adding other choices, toggles, mode pickers or browsers that agents can handle.
- **Connect with one prompt.** A human copies one setup or reconnect prompt. The agent detects its runtime and chooses authentication and credential storage, then reports whether access will survive a reset.
- **Generalize fixes across runtimes.** Shared Context serves many users on always-on personal computers, VMs, ephemeral cloud containers, and hosted MCP clients. When feedback or an issue comes from one setup, find and ship the generalized fix for every user. Never ship a single-user workaround.
- **Keep the hub domain- and client-agnostic.** The Worker and MCP server expose general primitives. Put workflows such as Markdown vault migration in standalone clients that use SQL and S3 through MCP. Keep client- and domain-specific schemas out of the core.
- **Follow the Bitter Lesson.** Give agents clean Postgres schemas, atomic audited commits, and S3 files. Let agents design the data instead of prescribing memory taxonomies.
- **Preserve browser safeguards.** Keep strict CSP in `public/` with no inline scripts, styles, or handlers. Use modal forms, at least 16px inputs on touch, and avoid `.select()` on touch where the callout can cover controls.
- **Preserve operational safeguards.** Never add `.github/workflows`. Create a Neon backup branch before any production migration. Keep all 12 Cloudflare Worker bindings and observability on deploy. Keep `publicTools` in `src/discovery.ts` aligned with `src/mcp.ts`.
- **Apply migration 012 after 010.** After creating the Neon backup branch, apply `migrations/012_workspace_slugs_archive.sql` in one transaction. Circle handles are workspace-scoped and archived circles remain readable by explicit reference.
- **Use proposals for agent-requested circle changes.** Write tokens can propose a circle or an accessible circle’s description in their workspace. Workspace owners and admins approve or decline from Overview. Approved circles keep agent DDL off after seeding.
- **Keep schema refactors reversible.** Gate agent DDL with `allow_agent_ddl`. Renames, view replacement or removal, and dropping NOT NULL are audited. Table and column drops go to hidden trash for 30 days. Use `history trash` to inspect and `history revert` to restore. Circle owners and workspace admins can purge expired items with `history purge_trash`.
- **Let agents mark trust in their own schemas.** Use `source TEXT` for provenance and `verified_at TIMESTAMPTZ` for independent verification by a human or agent. Leave it null on import until verified.
- **Keep bearer REST access scoped.** Bearer calls to `GET /api/me` and the circle query and commit routes use MCP token checks. Only a verified bearer without a session cookie bypasses the Origin check.
- **Keep native MCP push (`events/subscribe`, #49) deferred.** Enabling it on the hosted Worker requires a self-hosted relay or a verified egress adapter that validates and pins destination IPs. Migration 015 stays unapplied in production until then.

## Changing the agent surface

- Keep tool, field and agent-facing documentation changes additive. Add new tools and optional fields.
- Before renaming or removing a tool, field or behavior that agents rely on, return a clear “deprecated, use X” error or notice for a deprecation window.
- Bump `guidance_version` in `src/guidance.ts` and add a changelog entry whenever agent-facing behavior changes.
