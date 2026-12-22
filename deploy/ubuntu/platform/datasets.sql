BEGIN;
CREATE TABLE IF NOT EXISTS dataset_versions (
    id bigserial PRIMARY KEY,
    space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
    name text NOT NULL,
    version integer NOT NULL,
    source text NOT NULL,
    fields jsonb NOT NULL,
    records jsonb NOT NULL,
    created timestamptz NOT NULL DEFAULT now(),
    UNIQUE(space_id,id),
    UNIQUE(space_id,name,version)
);
CREATE TABLE IF NOT EXISTS dataset_grants (
    space_id bigint NOT NULL,
    dataset_id bigint NOT NULL,
    agent_id bigint NOT NULL,
    version integer NOT NULL,
    PRIMARY KEY(dataset_id,agent_id,version),
    FOREIGN KEY(space_id,dataset_id) REFERENCES dataset_versions(space_id,id) ON DELETE CASCADE,
    FOREIGN KEY(space_id,agent_id,version) REFERENCES private_agent_versions(space_id,agent_id,version) ON DELETE CASCADE
);
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS dataset_id bigint REFERENCES dataset_versions ON DELETE CASCADE;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS row_number integer;
ALTER TABLE turns ADD COLUMN IF NOT EXISTS dataset_id bigint REFERENCES dataset_versions ON DELETE CASCADE;
ALTER TABLE turns ADD COLUMN IF NOT EXISTS row_number integer;
COMMIT;
