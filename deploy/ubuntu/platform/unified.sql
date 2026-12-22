BEGIN;
CREATE TABLE IF NOT EXISTS resource_links (
 space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
 kind text NOT NULL,
 external_id text NOT NULL,
 local_id bigint NOT NULL,
 version integer NOT NULL,
 details jsonb NOT NULL DEFAULT '{}',
 created timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(space_id,kind,external_id)
);
CREATE INDEX IF NOT EXISTS linked_local ON resource_links(space_id,kind,local_id);
CREATE TABLE IF NOT EXISTS space_events (
 id bigserial PRIMARY KEY,
 space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
 actor text NOT NULL,
 action text NOT NULL,
 resource text NOT NULL,
 created timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE evaluations ADD COLUMN IF NOT EXISTS ml_result jsonb;
CREATE TABLE IF NOT EXISTS resource_shares (
 id bigserial PRIMARY KEY,
 space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
 recipient text NOT NULL REFERENCES portal_users(username) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('dataset','agent','report')),
 resource_id bigint NOT NULL,
 version integer NOT NULL,
 title text NOT NULL,
 created timestamptz NOT NULL DEFAULT now(),
 UNIQUE(space_id,recipient,kind,resource_id,version)
);
CREATE INDEX IF NOT EXISTS received_shares ON resource_shares(recipient,id DESC);
COMMIT;
