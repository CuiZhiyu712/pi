BEGIN;
CREATE TABLE IF NOT EXISTS evaluations (
    id bigserial PRIMARY KEY,
    space_id bigint NOT NULL,
    dataset_id bigint NOT NULL,
    input_col integer NOT NULL,
    expected_col integer NOT NULL,
    start_row integer NOT NULL,
    sample_count integer NOT NULL,
    created timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY(space_id,dataset_id) REFERENCES dataset_versions(space_id,id) ON DELETE CASCADE
);
ALTER TABLE turns ADD COLUMN IF NOT EXISTS evaluation_id bigint REFERENCES evaluations ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS evaluation_turns ON turns(evaluation_id) WHERE evaluation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS evaluation_history ON evaluations(space_id,id DESC);
ALTER TABLE turns ADD COLUMN IF NOT EXISTS eval_slot integer DEFAULT 0;
ALTER TABLE turns ADD COLUMN IF NOT EXISTS model_calls jsonb;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS evaluation_id bigint REFERENCES evaluations ON DELETE CASCADE;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS eval_slot integer;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS eval_node integer;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS eval_name text;
CREATE INDEX IF NOT EXISTS evaluation_runs ON workflow_runs(evaluation_id) WHERE evaluation_id IS NOT NULL;
ALTER TABLE evaluations ADD COLUMN IF NOT EXISTS grading text NOT NULL DEFAULT 'exact'
    CHECK(grading IN ('exact','judge_v1'));
CREATE TABLE IF NOT EXISTS evaluation_judgments (
    id bigserial PRIMARY KEY,
    evaluation_id bigint NOT NULL REFERENCES evaluations ON DELETE CASCADE,
    row_number integer NOT NULL,
    slot integer NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','done','failed','skipped')),
    verdict jsonb,
    calls jsonb NOT NULL DEFAULT '[]',
    UNIQUE(evaluation_id,row_number,slot)
);
CREATE INDEX IF NOT EXISTS pending_judgments ON evaluation_judgments(id) WHERE status='queued';
COMMIT;
