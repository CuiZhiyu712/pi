"""Private workspaces. All browser-supplied IDs are scoped to the signed-in account."""
import socket
from pathlib import Path
from flask import Blueprint, abort, g, redirect, render_template, request
from psycopg2.extras import execute_values


def routes(database, cache, vector):
    bp = Blueprint("spaces", __name__, url_prefix="/account/spaces")

    @bp.before_request
    def member_only():
        if not g.member:
            abort(403 if g.user else 401)

    @bp.errorhandler(400)
    @bp.errorhandler(409)
    @bp.errorhandler(429)
    def error(exc):
        return render_template("spaces.html", error=exc.description), exc.code

    def owned(cur, sid):
        cur.execute("SELECT id,name,instruction FROM spaces WHERE id=%s AND owner=%s", (sid, g.user))
        space = cur.fetchone()
        if not space:
            abort(404)
        return space

    @bp.get("/")
    @bp.get("/<int:sid>/")
    @bp.get("/<int:sid>/<int:cid>/")
    def home(sid=None, cid=None):
        with database() as cur:
            cur.execute("SELECT id,name FROM spaces WHERE owner=%s ORDER BY id DESC", (g.user,))
            spaces = cur.fetchall()
            if not sid and spaces:
                return redirect(f"/account/spaces/{spaces[0][0]}/")
            if sid is None:
                return render_template("spaces.html", spaces=spaces)
            space = owned(cur, sid)
            cur.execute("SELECT id,title FROM space_docs WHERE space_id=%s ORDER BY id DESC", (sid,))
            docs = cur.fetchall()
            cur.execute("SELECT id,title FROM conversations WHERE space_id=%s ORDER BY id DESC", (sid,))
            chats = cur.fetchall()
            turns = []
            if cid is not None:
                if not any(key == cid for key, _ in chats):
                    abort(404)
                cur.execute("""SELECT question,status,answer,sources FROM turns
                               WHERE chat_id=%s ORDER BY id""", (cid,))
                turns = cur.fetchall()
        return render_template("spaces.html", spaces=spaces, space=space, docs=docs,
                               chats=chats, cid=cid, turns=turns)

    @bp.post("/create")
    def create():
        name, instruction = request.form["name"].strip(), request.form["instruction"].strip()
        if not 1 <= len(name) <= 48 or not 1 <= len(instruction) <= 2000:
            abort(400, "请填写空间名称与智能体指令。")
        with database() as cur:
            cur.execute("SELECT username FROM portal_users WHERE username=%s FOR UPDATE", (g.user,))
            cur.execute("SELECT count(*) FROM spaces WHERE owner=%s", (g.user,))
            if cur.fetchone()[0] >= 20:
                abort(409, "每个账号最多创建 20 个空间。")
            cur.execute("""INSERT INTO spaces(owner,name,instruction) VALUES (%s,%s,%s)
                           ON CONFLICT DO NOTHING RETURNING id""", (g.user, name, instruction))
            row = cur.fetchone()
            if not row:
                abort(409, "此空间名称已使用。")
        return redirect(f"/account/spaces/{row[0]}/", 303)

    @bp.post("/<int:sid>/settings")
    def settings(sid):
        instruction = request.form["instruction"].strip()
        if not 1 <= len(instruction) <= 2000:
            abort(400, "智能体指令需填写 1 至 2000 字。")
        with database() as cur:
            owned(cur, sid)
            cur.execute("UPDATE spaces SET instruction=%s WHERE id=%s", (instruction, sid))
        return redirect(f"/account/spaces/{sid}/", 303)

    @bp.post("/<int:sid>/docs")
    def upload(sid):
        with database() as cur:
            owned(cur, sid)
        if not cache.set("upload:" + g.user, "1", ex=3, nx=True):
            abort(429, "上传过于频繁，请稍后重试。")
        file = request.files["file"]
        title = Path(file.filename or "").name[:160]
        text = extract(title, file.read(4194305))
        chunks = [(i, text[i:i+900]) for i in range(0, len(text), 800) if text[i:i+900].strip()]
        with database() as cur:
            cur.execute("SELECT id FROM spaces WHERE id=%s FOR UPDATE", (sid,))
            cur.execute("SELECT count(*) FROM space_docs WHERE space_id=%s", (sid,))
            if cur.fetchone()[0] >= 30:
                abort(409, "每个空间最多保存 30 份资料。")
            cur.execute("INSERT INTO space_docs(space_id,title,body) VALUES (%s,%s,%s) RETURNING id",
                        (sid, title, text))
            doc = cur.fetchone()[0]
            execute_values(cur, "INSERT INTO space_chunks(doc_id,part,body,embedding) VALUES %s",
                           [(doc, i, body, vector(body)) for i, body in chunks],
                           template="(%s,%s,%s,%s::vector)", page_size=10)
        return redirect(f"/account/spaces/{sid}/", 303)

    @bp.post("/<int:sid>/docs/<int:doc>/delete")
    def remove(sid, doc):
        with database() as cur:
            owned(cur, sid)
            cur.execute("DELETE FROM space_docs WHERE id=%s AND space_id=%s", (doc, sid))
            if not cur.rowcount:
                abort(404)
        return redirect(f"/account/spaces/{sid}/", 303)

    @bp.post("/<int:sid>/send")
    def send(sid):
        question = request.form["question"].strip()
        mode = request.form["mode"]
        cid = request.form.get("chat", type=int)
        if mode not in ("private", "shared", "chat") or not 1 <= len(question) <= 4000:
            abort(400, "请检查问题长度和资料来源。")
        with database() as cur:
            owned(cur, sid)
            cur.execute("SELECT username FROM portal_users WHERE username=%s FOR UPDATE", (g.user,))
            if cid is not None:
                cur.execute("SELECT id FROM conversations WHERE space_id=%s AND id=%s", (sid, cid))
                if not cur.fetchone():
                    abort(404)
            cur.execute("""SELECT count(*),count(*) FILTER(WHERE status IN ('queued','running'))
                           FROM turns JOIN conversations c ON c.id=chat_id JOIN spaces s ON s.id=c.space_id
                           WHERE owner=%s AND created>now()-interval '24 hours'""", (g.user,))
            count, active = cur.fetchone()
            if active or count >= 100:
                abort(429, "每个账号同时处理一个问题，24 小时内最多 100 次。")
            if cid is None:
                cur.execute("INSERT INTO conversations(space_id,title) VALUES (%s,%s) RETURNING id",
                            (sid, question[:35]))
                cid = cur.fetchone()[0]
            cur.execute("INSERT INTO turns(chat_id,question,mode) VALUES (%s,%s,%s) RETURNING id",
                        (cid, question, mode))
            job = cur.fetchone()[0]
        cache.lpush("knowledge:pending", job)
        return redirect(f"/account/spaces/{sid}/{cid}/#latest", 303)

    return bp


def extract(title, data):
    ext = Path(title).suffix.lower()
    if len(data) > 4194304:
        abort(400, "文件超过 4 MB。")
    if ext in (".pdf", ".docx"):
        try:
            with socket.socket(socket.AF_UNIX) as sock:
                sock.settimeout(14)
                sock.connect("/run/agent-parser.sock")
                sock.sendall(ext[1:].encode() + b"\n" + data)
                sock.shutdown(socket.SHUT_WR)
                with sock.makefile("rb") as stream:
                    data = stream.read(240001)
        except OSError:
            abort(400, "文档解析失败，请检查格式或转换为纯文本。")
    elif ext not in (".txt", ".md"):
        abort(400, "仅支持 PDF、DOCX、TXT、Markdown。")
    try:
        text = data.decode("utf-8-sig").strip()
    except UnicodeError:
        abort(400, "请将文本保存为 UTF-8 编码。")
    if not text or "\0" in text or len(text) > 60000:
        abort(400, "未提取到有效文本或超出 6 万字，请检查文件是否为扫描件。")
    return text
