"""Validate tool policy against transaction-local fixtures and an offline HTTP adapter."""
from contextlib import contextmanager
from secrets import token_hex
from unittest.mock import Mock
from flask import Blueprint, Flask, abort, g
from gateway import database
from plugins import register_plugins


def verify(cur):
    user = "tools_"+token_hex(8)
    cur.execute("INSERT INTO portal_users(username,password_hash,role,enabled) VALUES (%s,'','admin',false)", (user,))
    cur.execute("INSERT INTO spaces(owner,name,instruction) VALUES(%s,'demo','demo') RETURNING id", (user,))
    sid = cur.fetchone()[0]
    native = Mock(return_value={"kind":"ready","secret":"MUST_NOT_LEAK"})

    @contextmanager
    def db():
        yield cur

    def owned(cursor, space):
        cursor.execute("SELECT id,name,instruction FROM spaces WHERE id=%s AND owner=%s", (space,g.user))
        return cursor.fetchone() or abort(404)

    app = Flask(__name__)
    app.testing = True
    bp = Blueprint("spaces", __name__)
    register_plugins(bp, owned, db, native)
    app.register_blueprint(bp)
    admin = False

    @app.before_request
    def identity():
        g.member, g.admin, g.user = True, admin, user

    client = app.test_client()
    path = f"/{sid}/plugins"

    def post(action, job=0, tool="opik"):
        return client.post(f"{path}/{tool}", data=dict(action=action,job=job,url="https://invalid.example")).status_code

    def pending():
        cur.execute("SELECT id FROM plugin_calls WHERE space_id=%s AND status='waiting'", (sid,))
        return cur.fetchone()[0]

    assert client.get(path).status_code == post("enable") == 403
    admin = True
    assert client.get("/0/plugins").status_code == 404
    assert post("enable",tool="http") == 400
    assert post("request") == 409
    assert post("enable") == post("request") == 303
    assert post("request") == 409
    job = pending()
    assert post("disable") == post("enable") == 303
    assert post("approve",job) == 409
    assert post("request") == 303
    job = pending()
    assert post("reject",job) == 303
    assert post("approve",job) == 409
    assert post("request") == 303
    job = pending()
    assert post("enable",tool="ml") == 303
    assert post("approve",job,tool="ml") == 409
    native.assert_not_called()
    assert post("approve",job) == 303
    assert post("approve",job) == 409
    native.assert_called_once_with("platforms/opik")
    native.side_effect = OSError("MUST_NOT_LEAK")
    assert post("request") == 303
    assert post("approve",pending()) == 303
    page = client.get(path).get_data(as_text=True)
    assert "已连接" in page and "调用失败" in page and "MUST_NOT_LEAK" not in page
    native.side_effect=None
    native.return_value={"resources":[{"kind":"mcp","enabled":True},{"kind":"skill","enabled":True}]}
    assert post("enable",tool="mcp")==post("request",tool="mcp")==303
    assert post("approve",pending(),"mcp")==303
    assert "MCP 已启用 1 / 1" in client.get(path).get_data(as_text=True)


if __name__ == "__main__":
    with database() as cursor:
        try:
            verify(cursor)
        finally:
            cursor.connection.rollback()
    print("Admin policy, tool registration, approval, revocation, redaction and replay checks OK")
