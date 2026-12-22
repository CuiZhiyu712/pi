"""Private workspaces. All browser-supplied IDs are scoped to the signed-in account."""
import socket
from pathlib import Path
from flask import Blueprint, abort, g, redirect, render_template, request
from psycopg2.extras import execute_values
from retrieval import chunks, search
from flows import register, reserve
from datasets import register_datasets
from evaluations import register_evaluations
from unified import register_unified
from bridge import native,register_bridge
from classification import register_classification
from shares import register_shares
from runs import register_runs
from studio import register_studio, generation_options
from psycopg2.extras import Json
from experiments import register_experiments
from models import register_models
from plugins import register_plugins
from applications import register_apps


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
    @bp.route("/<int:sid>/data", methods=["GET", "POST"])
    @bp.route("/<int:sid>/", methods=["GET","POST"])
    @bp.get("/<int:sid>/<int:cid>/")
    def home(sid=None, cid=None):
        with database() as cur:
            cur.execute("SELECT id,name FROM spaces WHERE owner=%s ORDER BY id DESC", (g.user,))
            spaces = cur.fetchall()
            if not sid and spaces:
                recent = request.cookies.get("__Host-space",type=int)
                active = next((item[0] for item in spaces if item[0]==recent), spaces[0][0])
                return redirect(f"/account/spaces/{active}/")
            if sid is None:
                return render_template("spaces.html", spaces=spaces)
            space = owned(cur, sid)
            query = request.form.get("search","").strip()[:250]
            matches = search(cur, query, vector, space_id=sid, limit=5) if query else []
            cur.execute("""SELECT d.id,d.title,count(c.semantic),count(c.doc_id) FROM space_docs d
                           LEFT JOIN space_chunks c ON c.doc_id=d.id WHERE d.space_id=%s
                           GROUP BY d.id ORDER BY d.id DESC""", (sid,))
            docs = cur.fetchall()
            cur.execute("""SELECT c.id,c.title,v.name,v.version,v.mode FROM conversations c
                           LEFT JOIN private_agent_versions v ON (v.space_id,v.agent_id,v.version)=
                           (c.space_id,c.agent_id,c.agent_version) WHERE c.space_id=%s ORDER BY c.id DESC""", (sid,))
            chats = cur.fetchall()
            agents = list_agents(cur, sid)
            selected = None
            turns = []
            if cid is not None:
                selected = next((chat for chat in chats if chat[0] == cid), None)
                if not selected:
                    abort(404)
                cur.execute("""SELECT question,status,answer,sources FROM turns
                               WHERE chat_id=%s ORDER BY id""", (cid,))
                turns = cur.fetchall()
        template = "data.html" if request.path.endswith("/data") else "spaces.html"
        return render_template(template, spaces=spaces, space=space, docs=docs,
                               chats=chats, cid=cid, turns=turns, agents=agents, selected=selected,
                               chosen=request.args.get("agent", type=int), query=query, matches=matches)

    def list_agents(cur, sid):
        cur.execute("""SELECT a.id,v.name,v.instruction,v.mode,v.version
                       FROM private_agents a JOIN private_agent_versions v
                       ON (a.space_id,a.id,a.version)=(v.space_id,v.agent_id,v.version)
                       WHERE a.space_id=%s ORDER BY a.id DESC""", (sid,))
        return cur.fetchall()

    register(bp, owned, list_agents, database, cache)
    register_datasets(bp, owned, database, cache, reserve)
    register_evaluations(bp, owned, database, cache)
    register_unified(bp, owned, database, native)
    register_bridge(bp,owned,database)
    register_classification(bp,owned,database)
    register_shares(bp,owned,database)
    register_runs(bp,owned,database,cache)
    register_studio(bp,owned,database,cache)
    register_experiments(bp,owned,database)
    register_models(bp,owned,database)
    register_plugins(bp,owned,database,native)
    register_apps(bp,owned,database)

    @bp.get("/<int:sid>/docs/<int:doc>")
    def preview(sid, doc):
        with database() as cur:
            owned(cur, sid)
            cur.execute("SELECT title,body FROM space_docs WHERE id=%s AND space_id=%s", (doc,sid))
            row = cur.fetchone()
            if not row:
                abort(404)
        return {"title": row[0], "body": row[1]}

    @bp.get("/<int:sid>/agents")
    def studio(sid):
        with database() as cur:
            space = owned(cur, sid)
            agents = list_agents(cur, sid)
            cur.execute("""SELECT v.agent_id,v.generation FROM private_agent_versions v JOIN private_agents a
                           ON (a.space_id,a.id,a.version)=(v.space_id,v.agent_id,v.version) WHERE a.space_id=%s""",(sid,))
            options=dict(cur.fetchall())
            cur.execute("SELECT id,name FROM spaces WHERE owner=%s ORDER BY id DESC", (g.user,))
            spaces = cur.fetchall()
        return render_template("agents.html", space=space, agents=agents, spaces=spaces, options=options)

    @bp.post("/<int:sid>/agents")
    def save_agent(sid):
        action = request.form["action"]
        name = request.form["name"].strip()
        if action not in ("create", "copy", "edit") or not 1 <= len(name) <= 48:
            abort(400, "请填写 1 至 48 字的智能体名称。")
        with database() as cur:
            owned(cur, sid)
            cur.execute("SELECT id FROM spaces WHERE id=%s FOR UPDATE", (sid,))
            agents = list_agents(cur, sid)
            if action != "create":
                aid = request.form.get("agent", type=int)
                current = next((a for a in agents if a[0] == aid), None)
                if not current:
                    abort(404)
                if current[4] != request.form.get("version", type=int):
                    abort(409, "智能体已更新，请刷新页面后重试。")
            if action == "copy":
                instruction, mode = current[2:4]
                cur.execute("SELECT generation FROM private_agent_versions WHERE space_id=%s AND agent_id=%s AND version=%s",(sid,aid,current[4]))
                options=cur.fetchone()[0]
            else:
                options=generation_options()
                instruction, mode = request.form["instruction"].strip(), request.form["mode"]
            if not 1 <= len(instruction) <= 2000 or mode not in ("chat", "private", "shared"):
                abort(400, "请检查智能体指令和默认资料来源。")
            if any(a[1] == name and (action != "edit" or a[0] != aid) for a in agents):
                abort(409, "该空间已有同名智能体。")
            if action == "edit":
                cur.execute("""UPDATE private_agents SET name=%s,version=version+1
                               WHERE id=%s AND space_id=%s RETURNING version""", (name, aid, sid))
                version = cur.fetchone()[0]
            else:
                if len(agents) >= 30:
                    abort(409, "每个空间最多可创建 30 个智能体。")
                cur.execute("INSERT INTO private_agents(space_id,name) VALUES (%s,%s) RETURNING id",
                            (sid, name))
                aid, version = cur.fetchone()[0], 1
            cur.execute("""INSERT INTO private_agent_versions(space_id,agent_id,version,name,instruction,mode,generation)
                           VALUES (%s,%s,%s,%s,%s,%s,%s)""", (sid, aid, version, name, instruction, mode, Json(options)))
        return redirect(f"/account/spaces/{sid}/agents", 303)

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
        with database() as cur:
            cur.execute("SELECT id FROM spaces WHERE id=%s FOR UPDATE", (sid,))
            cur.execute("SELECT count(*) FROM space_docs WHERE space_id=%s", (sid,))
            if cur.fetchone()[0] >= 30:
                abort(409, "每个空间最多保存 30 份资料。")
            cur.execute("INSERT INTO space_docs(space_id,title,body) VALUES (%s,%s,%s) RETURNING id",
                        (sid, title, text))
            doc = cur.fetchone()[0]
            execute_values(cur, "INSERT INTO space_chunks(doc_id,part,body,embedding) VALUES %s",
                           [(doc, i, body, vector(title + " " + body)) for i, body in chunks(text)],
                           template="(%s,%s,%s,%s::vector)", page_size=10)
        return redirect(f"/account/spaces/{sid}/data" if request.form.get("center") else f"/account/spaces/{sid}/", 303)

    @bp.post("/<int:sid>/docs/<int:doc>/delete")
    def remove(sid, doc):
        with database() as cur:
            owned(cur, sid)
            cur.execute("DELETE FROM space_docs WHERE id=%s AND space_id=%s", (doc, sid))
            if not cur.rowcount:
                abort(404)
        return redirect(f"/account/spaces/{sid}/data" if request.form.get("center") else f"/account/spaces/{sid}/", 303)

    @bp.post("/<int:sid>/send")
    def send(sid):
        question = request.form["question"].strip()
        mode = request.form["mode"]
        cid = request.form.get("chat", type=int)
        if mode not in ("private", "shared", "chat") or not 1 <= len(question) <= 4000:
            abort(400, "请检查问题长度和资料来源。")
        with database() as cur:
            owned(cur, sid)
            reserve(cur, 1)
            if cid is not None:
                cur.execute("SELECT id FROM conversations WHERE space_id=%s AND id=%s", (sid, cid))
                if not cur.fetchone():
                    abort(404)
            if cid is None:
                aid, version = None, None
                if request.form.get("agent"):
                    aid = request.form.get("agent", type=int)
                    cur.execute("SELECT version FROM private_agents WHERE space_id=%s AND id=%s FOR SHARE", (sid, aid))
                    row = cur.fetchone()
                    if not row:
                        abort(404)
                    version = row[0]
                    if request.form.get("version", type=int) != version:
                        abort(409, "智能体已更新，请刷新页面后再提问。")
                cur.execute("""INSERT INTO conversations(space_id,title,agent_id,agent_version)
                               VALUES (%s,%s,%s,%s) RETURNING id""", (sid, question[:35], aid, version))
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
