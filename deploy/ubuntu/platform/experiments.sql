BEGIN;
ALTER TABLE dataset_versions ADD COLUMN IF NOT EXISTS source_view text;
CREATE TABLE IF NOT EXISTS dataset_lineage (
    space_id bigint NOT NULL,
    child_id bigint PRIMARY KEY,
    parent_id bigint NOT NULL,
    parent_rows jsonb NOT NULL,
    evaluation_id bigint REFERENCES evaluations ON DELETE SET NULL,
    FOREIGN KEY(space_id,child_id) REFERENCES dataset_versions(space_id,id) ON DELETE CASCADE,
    FOREIGN KEY(space_id,parent_id) REFERENCES dataset_versions(space_id,id) ON DELETE CASCADE,
    CHECK(child_id <> parent_id)
);
CREATE INDEX IF NOT EXISTS dataset_parent ON dataset_lineage(space_id,parent_id);
CREATE TABLE IF NOT EXISTS sample_reviews (
    evaluation_id bigint NOT NULL REFERENCES evaluations ON DELETE CASCADE,
    row_number integer NOT NULL,
    slot integer NOT NULL,
    passed boolean NOT NULL,
    reason text NOT NULL,
    reviewer text NOT NULL,
    reviewed timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(evaluation_id,row_number,slot)
);
COMMIT;
