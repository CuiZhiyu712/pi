"""Exercise the native queue and recovery without sending model requests or committing data."""
from contextlib import contextmanager
from secrets import token_hex
from unittest.mock import Mock
from flask import Blueprint, Flask, abort, g
from redis.exceptions import RedisError
from gateway import database
from runs import execution_metrics, register_runs
from worker import recover


def verify(cur):
    def fixture():
        user = "runs_"+token_hex(8)
        cur.execute("INSERT INTO portal_users(username,password_hash,role,enabled) VALUES (%s,'','member',false)", (user,))
        cur.execute("INSERT INTO spaces(owner,name,instruction) VALUES(%s,'test','demo') RETURNING id", (user,))
        return user, cur.fetchone()[0]

    user, sid = fixture()
    stranger, other = fixture()
    cur.execute("INSERT INTO conversations(space_id,title) VALUES(%s,'first') RETURNING id", (sid,))
    chat = cur.fetchone()[0]
    cur.execute("INSERT INTO turns(chat_id,question,mode) VALUES(%s,'q','chat') RETURNING id", (chat,))
    turn = cur.fetchone()[0]
    cur.execute("INSERT INTO workflows(space_id,name,steps) VALUES(%s,'demo','[{},{}]') RETURNING id", (sid,))
    fid = cur.fetchone()[0]
    cur.execute("""INSERT INTO workflow_runs(workflow_id,steps,prompt,revision,status,outputs)
                   VALUES(%s,'[{},{}]','q',1,'failed',
                   '[{"state":"done","answer":"a","calls":[{"total_tokens":8,"ms":2}]},{"state":"failed"}]')
                   RETURNING id""", (fid,))
    flow = cur.fetchone()[0]

    @contextmanager
    def db():
        yield cur

    def owned(cursor, space):
        cursor.execute("SELECT id,name,instruction FROM spaces WHERE id=%s AND owner=%s", (space, g.user))
        return cursor.fetchone() or abort(404)

    app = Flask(__name__)
    app.testing = True
    bp = Blueprint("spaces", __name__)
    cache = Mock()
    cache.lpush.side_effect = RedisError()
    register_runs(bp, owned, db, cache)
    app.register_blueprint(bp)
    base = f"/{sid}/runs"

    @app.before_request
    def identity():
        g.user, g.member, g.admin = user, True, False

    client = app.test_client()

    def action(kind, job, operation, confirm="", space=sid):
        cur.execute("SELECT revision FROM platform_runs WHERE space_id=%s AND kind=%s AND job_id=%s", (sid,kind,job))
        data = dict(action=operation, revision=cur.fetchone()[0], confirmed=confirm)
        return client.post(f"/{space}/runs/{kind}/{job}", data=data).status_code

    page = client.get(base).get_data(as_text=True)
    assert "8 Tokens" in page and "first" in page
    assert "first" not in client.get(base+"?kind=flow").get_data(as_text=True)
    user, stranger = stranger, user
    assert client.get(base).status_code == 404
    assert client.get(base+"/metrics").status_code == 404
    assert action("turn",turn,"pause") == action("turn",turn,"pause",space=other) == 404
    user = stranger
    assert action("flow",flow,"retry","yes") == 429
    assert action("turn",turn,"pause") == 303
    assert action("turn",turn,"pause") == 409
    assert action("turn",turn,"resume") == 303
    assert action("turn",turn,"cancel") == 303
    assert action("turn",turn,"resume") == 409
    for key in (None,token_hex(16)):
        cur.execute("""INSERT INTO turns(chat_id,question,mode,status,stream_key)
                       VALUES (%s,'retry','chat','failed',%s) RETURNING id""",(chat,key))
        parent=cur.fetchone()[0]
        assert action("turn",parent,"retry","yes")==303
        cur.execute("""SELECT t.id,t.stream_key FROM turns t JOIN run_retries r ON t.id=r.child
                       WHERE r.space_id=%s AND r.kind='turn' AND r.parent=%s""",(sid,parent))
        child,new_key=cur.fetchone()
        if key is None:
            assert new_key is None
        else:
            assert new_key and new_key!=key
        assert action("turn",child,"cancel")==303
    assert action("flow",flow,"retry") == 400
    cur.execute("INSERT INTO model_routes VALUES(%s,'flow','deepseek-flash',NULL,256)", (sid,))
    for _ in range(2):
        assert action("flow",flow,"retry","yes") == 303
    assert cache.lpush.call_count == 4
    cur.execute("SELECT max_tokens FROM model_snapshots WHERE space_id=%s AND kind='flow'", (sid,))
    assert cur.fetchall() == [(1400,), (1400,)]
    cur.execute("SELECT outputs FROM workflow_runs WHERE workflow_id=%s AND status='queued'", (fid,))
    assert cur.fetchall() == [([{"state":"done","answer":"a"},{"state":"pending"}],)]
    cur.execute("SELECT count(*) FROM space_events WHERE space_id=%s AND action='run_pause'", (sid,))
    assert cur.fetchone() == (1,)
    assert client.get(base+"/metrics?days=-1").status_code == 400
    cur.execute("""INSERT INTO turns(chat_id,question,mode,status,answer,trace)
                   VALUES (%s,'q','chat','done','reply',
                    '[{"tool":"clock","outcome":"returned","ms":2},{"tool":"file","outcome":"empty","ms":4}]'),
                   (%s,'q','private','done','no documents','[]'),
                   (%s,'q','chat','failed',NULL,'[{"tool":"file","outcome":"failed","ms":10}]')""",
                (chat,chat,chat))
    summary = execution_metrics(cur, sid, 7)
    assert (summary["completed"], summary["attempts"]) == (1,6), summary
    assert (summary["succeeded"], summary["invoked"]) == (2,3)
    assert summary["calls"][0] == ("file",0,1,2,10)
    page = client.get(base+"/metrics?days=7").get_data(as_text=True)
    assert "66.7%" in page and "16.7%" in page
    assert execution_metrics(cur, other, 7)["invoked"] == 0


def verify_recovery(cur):
    # Shadow every table touched by startup recovery, including the global queue.
    cur.execute("""CREATE TEMP TABLE workflow_runs(status text,created timestamptz DEFAULT now(),outputs jsonb,error text);
                   CREATE TEMP TABLE turns(status text,answer text);
                   CREATE TEMP TABLE portal_questions(status text,answer text);
                   CREATE TEMP TABLE evaluation_judgments(status text);
                   INSERT INTO turns VALUES ('running'),('paused');
                   INSERT INTO workflow_runs(status,outputs) VALUES ('running','[{"state":"done"},{"state":"pending"}]'),
                   ('running','[{"state":"running"}]'),('waiting','[]')""")
    recover(cur)
    recover(cur)
    cur.execute("SELECT status FROM workflow_runs ORDER BY status")
    assert cur.fetchall() == [("failed",),("queued",),("waiting",)]
    cur.execute("SELECT status FROM turns ORDER BY status")
    assert cur.fetchall() == [("failed",),("paused",)]


if __name__ == "__main__":
    with database() as cursor:
        try:
            verify(cursor)
            verify_recovery(cursor)
        finally:
            cursor.connection.rollback()
    print("Owner isolation, queue control, limits, checkpoint retry and recovery OK")
