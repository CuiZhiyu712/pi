"""Account management and shared knowledge for the HTTPS gateway."""
import hashlib
import os
import re
import secrets
from contextlib import closing, contextmanager
from pathlib import Path

import psycopg2
import redis
from flask import Flask, abort, g, redirect, render_template, request
from werkzeug.security import check_password_hash, generate_password_hash
from spaces import routes, extract
from libraries import folders, destination, register_shared, split_options
from applications import register_api
from retrieval import index_shared, search

app = Flask(__name__, static_url_path="/account/assets")
app.config["MAX_CONTENT_LENGTH"] = 5 * 1024 * 1024
cookie = "__Host-agent"
origin = "https://49.234.14.236"
credentials = Path(os.environ["CREDENTIALS_DIRECTORY"])
cache = redis.Redis(password=(credentials / "redis").read_text().strip(),
                    decode_responses=True, socket_timeout=3, socket_connect_timeout=3)


@contextmanager
def database():
    with closing(psycopg2.connect(host="127.0.0.1", dbname="personal_agent",
                 user="personal_agent", connect_timeout=3,
                 password=(credentials / "postgres").read_text().strip())) as conn:
        with conn, conn.cursor() as cur:
            yield cur


def initialize(password):
    with database() as cur:
        cur.execute("""
            CREATE TABLE IF NOT EXISTS portal_users (
                username text PRIMARY KEY, password_hash text NOT NULL,
                role text NOT NULL CHECK(role IN ('admin','reader','member')),
                enabled boolean DEFAULT true, version int DEFAULT 1);
            CREATE TABLE IF NOT EXISTS portal_docs (
                id bigserial PRIMARY KEY, title text NOT NULL, body text NOT NULL,
                embedding vector(2048) NOT NULL);
            CREATE TABLE IF NOT EXISTS portal_audit (
                created timestamptz DEFAULT now(), actor text, action text, target text);
            CREATE TABLE IF NOT EXISTS portal_questions (
                id bigserial PRIMARY KEY, actor text NOT NULL, question text NOT NULL,
                created timestamptz DEFAULT now(), status text DEFAULT 'queued',
                answer text, sources text[]);
        """)
        cur.execute("INSERT INTO portal_users(username,password_hash,role) VALUES ('admin',%s,'admin') ON CONFLICT DO NOTHING",
                    (generate_password_hash(password),))


@app.before_request
def identity():
    if request.endpoint=="app_api" and "Origin" not in request.headers:
        g.user,g.admin,g.member=None,False,False
        return
    if request.method == "POST" and request.headers.get("Origin") != origin:
        abort(403)
    g.user = None
    g.admin = False
    g.member = False
    token = request.cookies.get(cookie, "")
    if re.fullmatch(r"[\w-]{43}", token):
        record = cache.get("login:" + token)
        if record:
            name, version = record.split(":")
            with database() as cur:
                cur.execute("SELECT role FROM portal_users WHERE username=%s AND version=%s AND enabled", (name, version))
                row = cur.fetchone()
                if row:
                    g.user, g.admin = name, row[0] == "admin"
                    g.member = row[0] in ("member", "admin")


@app.get("/check")
def check():
    return "", 204 if g.admin else 403 if g.user else 401


@app.post("/account/login")
def login():
    name = request.form.get("name", "")
    password = request.form.get("password", "")
    with database() as cur:
        cur.execute("SELECT password_hash,version,enabled FROM portal_users WHERE username=%s", (name,))
        row = cur.fetchone()
    digest = row[0] if row else "scrypt:32768:8:1$unknown$invalid"
    if not check_password_hash(digest, password) or not row or not row[2]:
        return render_template("portal.html", error="用户名或密码错误"), 401
    token = secrets.token_urlsafe(32)
    cache.setex("login:" + token, 28800, f"{name}:{row[1]}")
    response = redirect("/account/start", 303)
    response.set_cookie(cookie, token, max_age=28800, secure=True, httponly=True, samesite="Strict")
    return response


@app.get("/account/start")
def start():
    return redirect("/account/spaces/overview" if g.member else "/account/")


@app.post("/account/logout")
def logout():
    if g.user:
        cache.delete("login:" + request.cookies[cookie])
    response = redirect("/account/", 303)
    response.delete_cookie(cookie, secure=True, httponly=True, samesite="Strict")
    return response


@app.post("/account/users")
def users():
    if not g.admin:
        abort(403)
    name = request.form["name"]
    role = request.form["role"]
    password = request.form.get("password", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{3,32}", name) or role not in ("admin", "member", "reader", "disabled"):
        abort(400)
    if name == "admin" and role != "admin" or name == g.user and role != "admin":
        abort(400)
    with database() as cur:
        if role == "disabled":
            cur.execute("UPDATE portal_users SET enabled=false, version=version+1 WHERE username=%s", (name,))
        elif 14 <= len(password) <= 128:
            cur.execute("""INSERT INTO portal_users(username,password_hash,role) VALUES (%s,%s,%s)
                ON CONFLICT (username) DO UPDATE SET password_hash=excluded.password_hash,
                role=excluded.role,enabled=true,version=portal_users.version+1""",
                        (name, generate_password_hash(password), role))
        else:
            abort(400)
        cur.execute("INSERT INTO portal_audit(actor,action,target) VALUES (%s,%s,%s)", (g.user,role,name))
    return redirect("/account/", 303)


def vector(text):
    # Character bigrams work offline for Chinese text. They measure lexical overlap.
    counts = [0] * 2048
    text = "".join(text.lower().split())
    for i, char in enumerate(text):
        for part in (char, text[i:i+2]):
            counts[int.from_bytes(hashlib.blake2s(part.encode(), digest_size=2).digest(), "big") % 2048] += 1
    return counts


@app.post("/account/docs")
def publish():
    if not g.admin:
        abort(403)
    with database() as cur:
        if "remove" in request.form:
            cur.execute("DELETE FROM portal_docs WHERE id=%s", (int(request.form["remove"]),))
        elif "move" in request.form:
            cur.execute("UPDATE portal_docs SET folder=%s WHERE id=%s",
                        (destination(cur,None),request.form.get("move",type=int)))
            if not cur.rowcount:
                abort(404)
        else:
            folder=destination(cur,None)
            file=request.files.get("file")
            if file:
                title=Path(file.filename).name[:100]
                body=extract(title,file.read(4194305))
            else:
                title, body = request.form["title"].strip(), request.form["body"].strip()
            if not 1 <= len(title) <= 100 or not 1 <= len(body) <= (60000 if file else 12000):
                abort(400)
            cur.execute("INSERT INTO portal_docs(title,body,embedding,folder) VALUES (%s,%s,%s::vector,%s) RETURNING id",
                        (title, body, vector(title + body),folder))
            index_shared(cur, cur.fetchone()[0], title, body, vector,*split_options())
    return redirect("/account/", 303)


@app.post("/account/ask")
def ask():
    if not g.admin:
        abort(403)
    question = request.form["question"].strip()
    if not 1 <= len(question) <= 500:
        abort(400)
    if not cache.set("ask:" + g.user, "1", ex=10, nx=True):
        abort(429)
    with database() as cur:
        cur.execute("INSERT INTO portal_questions(actor,question) VALUES (%s,%s) RETURNING id",
                    (g.user, question))
        job = cur.fetchone()[0]
    cache.lpush("knowledge:pending", job)
    return redirect("/account/", 303)


@app.route("/account/", methods=["GET", "POST"])
def portal():
    if not g.user:
        return render_template("portal.html")
    query = request.form.get("q", "").strip()[:250]
    accounts = []
    questions = []
    with database() as cur:
        libraries=folders(cur,None,g.user)
        current=request.args.get("folder",type=int)
        if current is not None and current not in libraries:
            abort(404)
        selected=[current] if current is not None else list(libraries)
        readers={}
        if g.admin:
            cur.execute("SELECT folder,array_agg(username ORDER BY username) FROM folder_readers GROUP BY folder")
            readers=dict(cur.fetchall())
            cur.execute("SELECT username, role, enabled FROM portal_users ORDER BY username")
            accounts = cur.fetchall()
            cur.execute("""SELECT question,status,answer,sources FROM portal_questions
                           WHERE actor=%s ORDER BY id DESC LIMIT 5""", (g.user,))
            questions = cur.fetchall()
        hits = {}
        if query:
            hits = {hit.doc: hit for hit in search(cur, query, vector, space_id=None, limit=5, unique_docs=True,
                                                   actor=g.user,selected=selected)}
            ids = list(hits)
            cur.execute("""SELECT id,title,body,coalesce(folder,0) FROM portal_docs WHERE id=ANY(%s::bigint[])
                           AND coalesce(folder,0)=ANY(%s::bigint[])
                           ORDER BY array_position(%s::bigint[], id)""", (ids,selected,ids))
        else:
            cur.execute("""SELECT id,title,body,coalesce(folder,0) FROM portal_docs
                           WHERE coalesce(folder,0)=ANY(%s::bigint[]) ORDER BY id DESC LIMIT 30""",(selected,))
        docs = cur.fetchall()
        spaces = []
        if g.member:
            cur.execute("SELECT id,name FROM spaces WHERE owner=%s ORDER BY id DESC",(g.user,))
            spaces = cur.fetchall()
    sid = request.cookies.get("__Host-space",type=int)
    space = next((s for s in spaces if s[0]==sid),spaces[0] if spaces else None)
    return render_template("portal.html", accounts=accounts, docs=docs, query=query, questions=questions, hits=hits,
                           space=space,spaces=spaces,libraries=libraries,current=current,readers=readers)


app.register_blueprint(routes(database, cache, vector))
register_shared(app,database)
register_api(app,database)

if __name__ == "__main__":
    import sys
    initialize(sys.stdin.readline().strip())
