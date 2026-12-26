"""Exercise the retrieval UI on a private PostgreSQL socket using temporary tables only."""
import os
from contextlib import closing, contextmanager
from pathlib import Path
from unittest.mock import patch

import psycopg2
from flask import Blueprint, Flask, abort, g
from psycopg2.extras import Json

from rag_eval import register_rag_eval


def vector(text):
    return [int("差旅" in text),int("设备" in text)] + [0]*2046


@contextmanager
def database():
    with conn, conn.cursor() as cur:
        yield cur


def owned(cur, sid):
    cur.execute("SELECT id,name FROM spaces WHERE id=%s AND owner=%s",(sid,g.user))
    return cur.fetchone() or abort(404)


def seed():
    with database() as cur:
        cur.execute("""CREATE TEMP TABLE spaces(id bigint PRIMARY KEY, name text, owner text);
                       CREATE TEMP TABLE dataset_versions(id bigint,space_id bigint,name text,version int,
                       fields jsonb,records jsonb,source text,UNIQUE(space_id,id));
                       CREATE TEMP TABLE knowledge_folders(id bigint,space_id bigint,name text);
                       CREATE TEMP TABLE portal_users(username text,enabled boolean,role text);
                       CREATE TEMP TABLE folder_readers(folder bigint,username text);
                       CREATE TEMP TABLE space_docs(id bigint,space_id bigint,title text,folder bigint);
                       CREATE TEMP TABLE portal_docs(id bigint,title text,folder bigint);
                       CREATE TEMP TABLE portal_chunks(doc_id bigint,part int,body text,embedding vector(2048),
                       semantic vector(512));
                       CREATE TEMP TABLE space_chunks(LIKE portal_chunks);
                       INSERT INTO spaces VALUES (1,'测试空间','tester'),(2,'隔离空间','other');
                       INSERT INTO portal_users VALUES ('tester',true,'member');
                       INSERT INTO knowledge_folders VALUES (3,NULL,'制度'),(4,NULL,'保密'),(5,2,'他人');
                       INSERT INTO folder_readers VALUES (3,'tester');
                       INSERT INTO space_docs VALUES (1,1,'差旅',NULL),(2,2,'他人文件',NULL);
                       INSERT INTO portal_docs VALUES (1,'设备',3),(2,'保密文件',4)""")
        migration = Path(__file__).with_name("rag_eval.sql").read_text(encoding="utf-8")
        cur.execute(migration.removeprefix("BEGIN;").strip().removesuffix("COMMIT;")
                    .replace("CREATE TABLE IF NOT EXISTS","CREATE TEMP TABLE IF NOT EXISTS"))
        cur.execute("INSERT INTO dataset_versions VALUES (1,1,'问答',1,%s,%s,'csv'),(2,2,'隔离',1,%s,%s,'csv')",
                    (Json(["问题","目标"]),Json([["差旅","p1"],["差旅和设备","p1，s1"],["设备","s2"]]),
                     Json(["问题","目标"]),Json([["他人","p2"]])))
        cur.execute("INSERT INTO space_chunks VALUES (1,0,'差旅',%s::vector,NULL)",(vector("差旅"),))
        cur.execute("INSERT INTO portal_chunks VALUES (1,0,'设备',%s::vector,NULL)",(vector("设备"),))


def verify():
    app = Flask(__name__)
    app.testing = True
    bp = Blueprint("spaces",__name__,url_prefix="/account/spaces")

    @bp.before_request
    def identity():
        g.user, g.member, g.admin = "tester", True, False

    register_rag_eval(bp,owned,database,vector)
    app.register_blueprint(bp)
    client = app.test_client()
    url = "/account/spaces/1/evaluations/rag"
    form = dict(dataset=1,question=0,reference=1,start=1,count=2,k=1,library=["p0","s3"],
                threshold=0,reorder="on")
    page = client.get(url).get_data(as_text=True)
    assert "设备" in page and "保密文件" not in page and "他人文件" not in page
    assert client.get(url+"?dataset=2").status_code == 404
    assert client.get(url.replace("/1/","/2/")).status_code == 404
    for change,code in ((dict(library=["s4"]),403),(dict(library=["p5"]),403),
                        (dict(count=3),400),(dict(dataset=2),404),(dict(count=21),400),
                        (dict(k=0),400),(dict(threshold="nan"),400),(dict(reference=0),400)):
        assert client.post(url,data=form|change).status_code == code
    first = client.post(url,data=form,follow_redirects=True)
    assert first.status_code == 200 and "75.0%" in first.get_data(as_text=True)
    second = client.post(url,data=form|dict(k=5),follow_redirects=True)
    page = second.get_data(as_text=True)
    assert "100.0%" in page and "75.0%" in page and "Recall@5" in page
    with database() as cur:
        cur.execute("SELECT count(*) FROM rag_evaluations")
        assert cur.fetchone() == (2,)
        cur.execute("DELETE FROM pg_temp.folder_readers")
    assert client.get(url+"?report=1").status_code == 404
    assert "设备" not in client.get(url).get_data(as_text=True)
    assert client.post(url,data=form).status_code == 403
    print("RAG evaluation: real search, multi-document recall, history and access checks OK")


if __name__ == "__main__":
    if not os.environ.get("PGHOST","").startswith("/tmp/"):
        raise SystemExit("Set PGHOST to a private PostgreSQL test socket under /tmp")
    with closing(psycopg2.connect("")) as conn, patch("retrieval.encode", return_value=None):
        seed()
        verify()
