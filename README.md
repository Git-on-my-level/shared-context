# Shared Context Hub

A selective, multi-circle shared context hub for people who use AI and agents heavily (starting with family context, designed to generalize to friends, co-workers, and external users).

## Stack
- **Database:** Neon Postgres 18 (`aws-us-east-1`, project `shared-context` / `dry-lab-87321982`, default branch `production`)
- **Object Storage:** Neon S3 (`aws-us-east-1`) for binary attachments via short-lived presigned URLs
- **API & MCP Server:** Cloudflare Worker exposing Streamable HTTP MCP (5-tool v1 surface) + OAuth 2.1 / scoped bearer tokens
- **Web UI:** Mobile-first human UI behind Google OAuth (Quick Add, Search, Pinned, Recent, Undo, Connected Agents)

See `DESIGN.md` for the full v1 architecture and Astra review decisions.
