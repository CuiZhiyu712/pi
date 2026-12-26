BEGIN;
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS memory_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS memory_capture boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS memory_space_owner ON spaces(owner,id);
CREATE TABLE IF NOT EXISTS memory_items (
    id bigserial PRIMARY KEY,
    owner text NOT NULL REFERENCES portal_users(username) ON DELETE CASCADE,
    space_id bigint,
    agent_id bigint,
    topic text NOT NULL CHECK (length(topic) BETWEEN 1 AND 40),
    content text NOT NULL CHECK (length(content) BETWEEN 1 AND 400),
    importance integer NOT NULL CHECK (importance BETWEEN 1 AND 5),
    manual boolean NOT NULL,
    semantic vector(512),
    updated timestamptz NOT NULL DEFAULT now(),
    CHECK (agent_id IS NULL OR space_id IS NOT NULL),
    FOREIGN KEY (owner,space_id) REFERENCES spaces(owner,id) ON DELETE CASCADE,
    FOREIGN KEY (space_id,agent_id) REFERENCES private_agents(space_id,id) ON DELETE CASCADE,
    UNIQUE NULLS NOT DISTINCT (owner,space_id,agent_id,topic)
);
COMMIT;
