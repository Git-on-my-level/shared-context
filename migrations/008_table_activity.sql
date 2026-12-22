-- Apply after 006 (and 007 where present) as the Worker login, in one transaction (psql -1).
-- Additive and safe to re-run.
SET LOCAL search_path = public;

-- Radar: daily reads vs. writes per circle and table. Best-effort telemetry written after
-- the business transaction commits: one read per successful query that references the
-- table, one write per commit that touches it. Counters only, never SQL text or rows.
CREATE TABLE IF NOT EXISTS table_activity_daily (
  day date NOT NULL,
  circle_id uuid NOT NULL REFERENCES circles ON DELETE CASCADE,
  table_name text NOT NULL,
  reads bigint NOT NULL DEFAULT 0,
  writes bigint NOT NULL DEFAULT 0,
  PRIMARY KEY(circle_id,day,table_name)
);

REVOKE ALL ON table_activity_daily FROM PUBLIC, shared_context_sql_exec;
