# Feedback score

Run the standalone client with an authenticated ctx CLI and a fixed UTC observation time.

```sh
node scripts/feedback-score.mjs --workspace WORKSPACE --circle CIRCLE --as-of 2026-12-30T12:00:00Z
```

The client reads only id, status, logged_at and count from ctx_feedback. Use the
same observation time to compare identical snapshots. This reads current state,
not historical state. Incomplete query results fail the run. Keep logged_at
immutable when reopening an item.

Pass --receipts FILE with a private JSON array of independently checked evidence.
Only closed rows with both passing references in one matching receipt leave
the count. Open or unknown statuses always count. The client checks receipt
fields, not the linked artifacts. Retire a receipt when reopening the item so
a subsequent closure requires new evidence.

```json
[{"id":1,"logged_at":"2026-12-28T00:00:00Z","regression_test":{"passed":true,"ref":"commit/test"},"live_check":{"passed":true,"ref":"deployment/probe"}}]
```

Where storage telemetry is available, pass --quota FILE containing a current
JSON object such as `{"size_bytes":100,"limit_bytes":200}`. An unreadable or
invalid supplied measurement fails the run. Omit the option only if no source
exists. The report then says unmeasured.
