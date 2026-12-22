BEGIN;
ALTER TABLE private_agent_versions ADD COLUMN IF NOT EXISTS generation jsonb NOT NULL DEFAULT '{}';
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS debug_generation jsonb;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS debug_instruction text;
CREATE TABLE IF NOT EXISTS studio_drafts (
    space_id bigint REFERENCES spaces ON DELETE CASCADE,
    agent bigint NOT NULL,
    base_version integer NOT NULL,
    draft jsonb NOT NULL,
    PRIMARY KEY(space_id,agent)
);
COMMIT;
