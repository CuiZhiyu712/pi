BEGIN;
CREATE TABLE IF NOT EXISTS published_apps (
 id bigserial PRIMARY KEY,
 space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
 agent_id bigint NOT NULL, version integer NOT NULL,
 FOREIGN KEY(space_id,agent_id,version) REFERENCES private_agent_versions ON DELETE CASCADE,
 enabled boolean NOT NULL DEFAULT true,
 token_hash text UNIQUE,
 schedule text, due timestamptz, hours integer CHECK(hours IN (1,24,168)),
 UNIQUE(space_id,agent_id,version)
);
CREATE TABLE IF NOT EXISTS app_requests (
 app bigint REFERENCES published_apps ON DELETE CASCADE,
 request_id text, turn_id bigint UNIQUE NOT NULL REFERENCES turns ON DELETE CASCADE,
 source text NOT NULL, PRIMARY KEY(app,source,request_id)
);
CREATE INDEX IF NOT EXISTS scheduled_apps ON published_apps(due) WHERE enabled AND due IS NOT NULL;
COMMIT;
