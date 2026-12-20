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
COMMIT;
