BEGIN;
CREATE TABLE IF NOT EXISTS workflows (
 id bigserial PRIMARY KEY,
 space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
 name text NOT NULL,
 revision integer NOT NULL DEFAULT 1,
 steps jsonb NOT NULL,
 UNIQUE(space_id,name)
);
CREATE TABLE IF NOT EXISTS workflow_runs (
 id bigserial PRIMARY KEY,
 workflow_id bigint NOT NULL REFERENCES workflows ON DELETE CASCADE,
 revision integer NOT NULL,
 steps jsonb NOT NULL,
 prompt text NOT NULL,
 outputs jsonb NOT NULL DEFAULT '[]',
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','done','failed')),
 error text,
 created timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workflow_run_history ON workflow_runs(workflow_id,id DESC);
CREATE INDEX IF NOT EXISTS pending_flows ON workflow_runs(id) WHERE status='queued';
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS waiting_node integer;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS cost integer;
ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_status_check;
ALTER TABLE workflow_runs ADD CONSTRAINT workflow_runs_status_check
    CHECK(status IN ('queued','running','done','failed','waiting','rejected','paused','cancelled'));
COMMIT;
