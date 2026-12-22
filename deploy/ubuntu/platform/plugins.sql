BEGIN;
CREATE TABLE IF NOT EXISTS space_plugins (
 space_id bigint NOT NULL REFERENCES spaces ON DELETE CASCADE,
 tool text NOT NULL,
 enabled boolean NOT NULL,
 PRIMARY KEY(space_id,tool)
);
CREATE TABLE IF NOT EXISTS plugin_calls (
 id bigserial PRIMARY KEY,
 space_id bigint NOT NULL,
 tool text NOT NULL,
 requested_by text NOT NULL,
 created timestamptz NOT NULL DEFAULT now(),
 reviewed_by text,
 reviewed timestamptz,
 status text NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','rejected','running','done','failed')),
 summary text,
 elapsed_ms int,
 FOREIGN KEY(space_id,tool) REFERENCES space_plugins ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS plugin_pending ON plugin_calls(space_id,tool) WHERE status='waiting';
CREATE INDEX IF NOT EXISTS plugin_history ON plugin_calls(space_id,id DESC);
COMMIT;
