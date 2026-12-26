BEGIN;
CREATE TABLE IF NOT EXISTS rag_evaluations (
    id bigserial PRIMARY KEY,
    space_id bigint NOT NULL,
    dataset_id bigint NOT NULL,
    settings jsonb NOT NULL,
    summary jsonb NOT NULL,
    samples jsonb NOT NULL,
    created timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (space_id,dataset_id) REFERENCES dataset_versions(space_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS rag_history ON rag_evaluations(space_id,dataset_id,id DESC);
COMMIT;
