# MCP Events compatibility (draft implementation)

Shared Context's commit log is a durable, permission-scoped event source. The draft event core implements a bounded, cursor-based feed and separate protocol encoders through the authenticated modern MCP HTTP API without changing legacy webhooks.

## Why two profiles

- [ChatGPT / Dot MCP Events](https://developers.openai.com/plugins/build/mcp-events) currently documents the webhook draft. Its discovery capability is top-level `events`, callback verification failure is -32015, and delivery message ID equals event ID. It does not consume final gap/terminated notifications.
- [Final SEP-3415](https://modelcontextprotocol.org/seps/3415-events-extension) negotiates the extension through modern discovery; callback failures use -32027. A delivery ID identifies a message on a subscription; event identity identifies the upstream commit. Poll has a response-level cursor; webhook requires a conservative acknowledged watermark.
- This draft provides typed event catalog, event identity, a read-authorized bounded poll source, both wire fixtures, and modern MCP HTTP discovery and polling. **Native webhook wake is unavailable** until verified egress and delivery lifecycle are implemented. No callbacks are sent.

## Remaining implementation gates before shipping native events

1. Confirm final SDK conformance of authenticated MCP 2.0 HTTP discovery, headers, results and events/list/poll. Existing clients keep legacy initialize and tools.
2. Use verified public HTTPS egress for both verification and event deliveries. Existing production Worker fetch does not expose proof of connect-time DNS pinning. The existing Node transport pins a validated address but currently discards responses, so it cannot perform verification challenge echo. Do not silently fallback to unvalidated fetch. A deployment-specific secure egress adapter must be proven and explicitly enabled; fail closed otherwise.
3. Add durable opt-in subscriptions with per-principal/canonical arguments/callback identity, short TTL, encrypted signing secrets, removal/revocation checks, bounded response body and categorized failures. Never expose raw callback response bodies; do not reuse legacy signatures or callback identity.
4. After commit, dispatch pending deliveries outside the original transaction; record independent acknowledgement and retry state per subscription, preserve IDs on retries, never advance watermark past a pending event. Replay through the authoritative commit history; handle refresh, expiration, and cancellation. Avoid delivering self-authored changes by default.
5. Keep old webhook lifecycle and tools unchanged. Test both wire profiles with synthetic data and local fake receiver first, then actual opt-in Dot and final SDK clients after the safe transport is confirmed. No real personal content in fixtures. Native Dot callback support is not advertised until this is done.

## Other agents

Claude Code's native MCP events and cloud routines have separate runtime limits. Cursor automations, Hermes, OpenClaw, and programmatically invoked Muse Code can be integrated via their documented authorized receiving surfaces; do not claim those are native MCP event clients without a live test. In particular, Meta's personal Muse assistant MCP connector support is not proof it can be woken while closed. See [Claude Code](https://code.claude.com/docs/en/mcp), [Muse connector guidelines](https://platform.muse.ai/docs), and [Muse Code](https://dev.meta.ai/docs/muse-code). Keep client-specific configuration outside the shared database core.
