BEGIN;
ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_status_check;
ALTER TABLE workflow_runs ADD CONSTRAINT workflow_runs_status_check
 CHECK(status IN ('queued','running','done','failed','waiting','rejected','paused','cancelled'));

-- A failed execution may have at most one successor, even after a double submit.
CREATE TABLE IF NOT EXISTS run_retries (
 space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('turn','flow')),
 parent bigint NOT NULL,
 child bigint NOT NULL,
 PRIMARY KEY(space_id,kind,parent),
 UNIQUE(space_id,kind,child)
);

-- Retain the native queue as the source of truth. Row revisions reject stale actions.
CREATE OR REPLACE VIEW platform_runs AS
 SELECT c.space_id,'turn'::text AS kind,t.id AS job_id,t.status,t.created,t.xmin::text AS revision,
        c.id AS resource_id,c.title AS title,c.agent_version AS version,t.dataset_id,t.evaluation_id,
        CASE WHEN t.status='failed' THEN t.answer END AS error,
        t.model_calls AS calls,NULL::jsonb AS outputs,1 AS units
 FROM turns t JOIN conversations c ON c.id=t.chat_id
 UNION ALL
 SELECT w.space_id,'flow',r.id,r.status,r.created,r.xmin::text,w.id,w.name,r.revision,r.dataset_id,
        r.evaluation_id,r.error,NULL,r.outputs,coalesce(r.cost,jsonb_array_length(r.steps))
 FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
 UNION ALL
 SELECT e.space_id,'judge',j.id,j.status,e.created,j.xmin::text,e.id,
        '评测 #'||e.id||' · 样本 '||j.row_number||' · 组 '||(j.slot+1),NULL,e.dataset_id,e.id,
        CASE WHEN j.status='failed' THEN '模型裁判未完成，请查看评测报告。' END,j.calls,NULL,1
 FROM evaluation_judgments j JOIN evaluations e ON e.id=j.evaluation_id;
COMMIT;
