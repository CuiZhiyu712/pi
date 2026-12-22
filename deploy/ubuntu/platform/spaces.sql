BEGIN;
ALTER TABLE portal_users DROP CONSTRAINT IF EXISTS portal_users_role_check;
ALTER TABLE portal_users ADD CONSTRAINT portal_users_role_check CHECK (role IN ('admin','member','reader'));
CREATE TABLE IF NOT EXISTS spaces (
    id bigserial PRIMARY KEY,
    owner text NOT NULL REFERENCES portal_users(username) ON DELETE CASCADE,
    name text NOT NULL,
    instruction text NOT NULL,
    UNIQUE(owner,name)
);
CREATE TABLE IF NOT EXISTS space_docs (
    id bigserial PRIMARY KEY,
    space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
    title text NOT NULL,
    body text NOT NULL
);
CREATE TABLE IF NOT EXISTS space_chunks (
    doc_id bigint NOT NULL REFERENCES space_docs ON DELETE CASCADE,
    part int NOT NULL,
    body text NOT NULL,
    embedding vector(2048) NOT NULL,
    PRIMARY KEY(doc_id,part)
);
CREATE TABLE IF NOT EXISTS conversations (
    id bigserial PRIMARY KEY,
    space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
    title text NOT NULL
);
CREATE TABLE IF NOT EXISTS turns (
    id bigserial PRIMARY KEY,
    chat_id bigint NOT NULL REFERENCES conversations ON DELETE CASCADE,
    question text NOT NULL,
    mode text NOT NULL CHECK(mode IN ('private','shared','chat')),
    status text NOT NULL DEFAULT 'queued',
    answer text,
    sources text[],
    created timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS turns_by_chat ON turns(chat_id,id);
CREATE INDEX IF NOT EXISTS turns_pending ON turns(id) WHERE status='queued';
CREATE UNIQUE INDEX IF NOT EXISTS one_active_turn ON turns(chat_id) WHERE status IN ('queued','running');
CREATE TABLE IF NOT EXISTS private_agents (
    id bigserial PRIMARY KEY,
    space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
    name text NOT NULL,
    version integer NOT NULL DEFAULT 1,
    UNIQUE(space_id,name),
    UNIQUE(space_id,id)
);
CREATE TABLE IF NOT EXISTS private_agent_versions (
    space_id bigint NOT NULL,
    agent_id bigint NOT NULL,
    version integer NOT NULL,
    name text NOT NULL,
    instruction text NOT NULL,
    mode text NOT NULL CHECK(mode IN ('chat','private','shared')),
    PRIMARY KEY(space_id,agent_id,version),
    FOREIGN KEY(space_id,agent_id) REFERENCES private_agents(space_id,id) ON DELETE CASCADE
);
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS agent_id bigint;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS agent_version integer;
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='conversations'::regclass AND conname='private_agent_config') THEN
        ALTER TABLE conversations ADD CONSTRAINT private_agent_config
            FOREIGN KEY(space_id,agent_id,agent_version) REFERENCES private_agent_versions(space_id,agent_id,version);
        ALTER TABLE conversations ADD CONSTRAINT complete_agent_reference
            CHECK ((agent_id IS NULL) = (agent_version IS NULL));
    END IF;
END $$;
CREATE TABLE IF NOT EXISTS portal_chunks (
    doc_id bigint NOT NULL REFERENCES portal_docs ON DELETE CASCADE,
    part integer NOT NULL,
    body text NOT NULL,
    embedding vector(2048) NOT NULL,
    semantic vector(512),
    PRIMARY KEY(doc_id,part)
);
ALTER TABLE space_chunks ADD COLUMN IF NOT EXISTS semantic vector(512);
CREATE INDEX IF NOT EXISTS pending_private ON space_chunks(doc_id,part) WHERE semantic IS NULL;
CREATE INDEX IF NOT EXISTS pending_shared ON portal_chunks(doc_id,part) WHERE semantic IS NULL;
COMMIT;
