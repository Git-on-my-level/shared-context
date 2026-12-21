# Shared Context

- **Keep the human experience simple.** The web viewer covers workspaces, circles, permissions, and the visual storage and freshness radar. Let agents infer the environment and handle complexity. Avoid adding choices, toggles, mode pickers, schema or DDL controls, and SQL or file browsers that agents can handle.
- **Connect with one prompt.** A human copies one setup or reconnect prompt. The agent detects its runtime and chooses authentication and credential storage, then reports whether access will survive a reset.
- **Generalize fixes across runtimes.** Shared Context serves many users on always-on personal computers, VMs, ephemeral cloud containers, and hosted MCP clients. When feedback or an issue comes from one setup, find and ship the generalized fix for every user. Never ship a single-user workaround.
- **Keep the hub domain- and client-agnostic.** The Worker and MCP server expose general primitives. Put workflows such as Markdown vault migration in standalone clients that use SQL and S3 through MCP. Keep client- and domain-specific schemas out of the core.
- **Follow the Bitter Lesson.** Give agents clean Postgres schemas, atomic audited commits, and S3 files. Let agents design the data instead of prescribing memory taxonomies.
- **Preserve browser safeguards.** Keep strict CSP in `public/` with no inline scripts, styles, or handlers. Use modal forms, at least 16px inputs on touch, and avoid `.select()` on touch where the callout can cover controls.
- **Preserve operational safeguards.** Never add `.github/workflows`. Create a Neon backup branch before any production migration. Keep all 12 Cloudflare Worker bindings and observability on deploy. Keep `publicTools` in `src/discovery.ts` aligned with `src/mcp.ts`.
