BEGIN;
CREATE TABLE IF NOT EXISTS model_catalog (
 name text PRIMARY KEY CHECK(name ~ '^[a-zA-Z0-9_.-]{1,80}$'),
 enabled boolean NOT NULL DEFAULT true
);
INSERT INTO model_catalog(name) VALUES ('deepseek-flash') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS model_routes (
 space_id bigint REFERENCES spaces ON DELETE CASCADE,
 kind text CHECK(kind IN ('turn','flow','judge')),
 model text NOT NULL REFERENCES model_catalog,
 fallback text REFERENCES model_catalog,
 max_tokens integer NOT NULL CHECK(max_tokens BETWEEN 128 AND 4096),
 PRIMARY KEY(space_id,kind)
);
CREATE TABLE IF NOT EXISTS model_snapshots (
 space_id bigint REFERENCES spaces ON DELETE CASCADE,
 kind text NOT NULL, job bigint NOT NULL, model text NOT NULL, fallback text, max_tokens integer NOT NULL,
 PRIMARY KEY(space_id,kind,job)
);
CREATE OR REPLACE FUNCTION pin_model() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sid bigint;
BEGIN
 IF TG_ARGV[0]='turn' THEN SELECT space_id INTO sid FROM conversations WHERE id=NEW.chat_id;
 ELSIF TG_ARGV[0]='flow' THEN SELECT space_id INTO sid FROM workflows WHERE id=NEW.workflow_id;
 ELSE SELECT space_id INTO sid FROM evaluations WHERE id=NEW.evaluation_id;
 END IF;
 INSERT INTO model_snapshots
 SELECT sid,TG_ARGV[0],NEW.id,coalesce(r.model,'deepseek-flash'),r.fallback,coalesce(r.max_tokens,1400)
 FROM (SELECT 1) x LEFT JOIN model_routes r ON r.space_id=sid AND r.kind=TG_ARGV[0];
 RETURN NEW;
END; $$;
CREATE OR REPLACE TRIGGER pin_turn AFTER INSERT ON turns FOR EACH ROW EXECUTE FUNCTION pin_model('turn');
CREATE OR REPLACE TRIGGER pin_flow AFTER INSERT ON workflow_runs FOR EACH ROW EXECUTE FUNCTION pin_model('flow');
CREATE OR REPLACE TRIGGER pin_judge AFTER INSERT ON evaluation_judgments FOR EACH ROW EXECUTE FUNCTION pin_model('judge');
COMMIT;
