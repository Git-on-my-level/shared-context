SET LOCAL search_path = public;

-- Concurrent commits insert their row before acquiring FOR NO KEY UPDATE on circles,
-- using a negative temporary seq so concurrent inserts never collide on commits_circle_seq,
-- then assign the final positive monotonic seq atomically when advancing head_commit_id.
CREATE SEQUENCE IF NOT EXISTS public.sc_commit_seq_tmp INCREMENT BY -1 MAXVALUE -1 START WITH -1 NO CYCLE;
REVOKE ALL ON SEQUENCE public.sc_commit_seq_tmp FROM PUBLIC, shared_context_sql_exec;
