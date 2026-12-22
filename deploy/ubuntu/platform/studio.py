"""Private agent drafts and isolated test conversations."""
from flask import abort, jsonify, redirect, request
from psycopg2.extras import Json
from flows import reserve


def generation_options():
    fmt=request.form.get("format","text")
    limit=request.form.get("max_tokens","")
    if fmt not in ("text","json") or limit and (not limit.isdecimal() or len(limit)>4 or not 128<=int(limit)<=4096):
        abort(400,"请检查输出格式和 Token 上限。")
    return dict(format=fmt,max_tokens=int(limit) if limit else None)


def register_studio(bp, owned, database, cache):
    @bp.route("/<int:sid>/studio/<int:aid>", methods=["GET", "POST"])
    def studio_version(sid, aid):
        with database() as cur:
            owned(cur, sid)
            versions = []
            if aid:
                cur.execute("""SELECT version,name,mode,instruction,coalesce(generation->>'format','text'),
                               coalesce(generation->>'max_tokens','') FROM private_agent_versions
                               WHERE space_id=%s AND agent_id=%s ORDER BY version DESC""", (sid, aid))
                versions = cur.fetchall()
                if not versions:
                    abort(404)
            if request.method == "GET":
                cur.execute("SELECT base_version,draft FROM studio_drafts WHERE space_id=%s AND agent=%s", (sid, aid))
                return jsonify(versions=versions, saved=cur.fetchone())
            version = versions[0][0] if versions else 0
            if version != request.form.get("version", type=int):
                abort(409, "请刷新后再保存草稿。")
            draft = {key: request.form[key] for key in ("name", "instruction", "mode", "variables", "format")}
            draft["max_tokens"]=generation_options()["max_tokens"] or ""
            if (len(draft["name"]) > 48 or len(draft["instruction"]) > 2000 or len(draft["variables"]) > 2000
                    or draft["mode"] not in ("chat", "private", "shared") or draft["format"] not in ("text", "json")):
                abort(400)
            cur.execute("""INSERT INTO studio_drafts(space_id,agent,base_version,draft) VALUES (%s,%s,%s,%s)
                           ON CONFLICT(space_id,agent) DO UPDATE SET base_version=excluded.base_version,
                           draft=excluded.draft""", (sid, aid, version, Json(draft)))
            return jsonify(saved=True)

    @bp.post("/<int:sid>/studio/debug")
    def debug_agent(sid):
        instruction = request.form["instruction"].strip()
        question = request.form["question"].strip()
        mode = request.form["mode"]
        if not (1 <= len(instruction) <= 2000 and 1 <= len(question) <= 4000 and mode in ("private", "shared", "chat")):
            abort(400, "请检查试跑问题和指令。")
        with database() as cur:
            owned(cur, sid)
            reserve(cur, 1)
            cur.execute("""INSERT INTO conversations(space_id,title,debug_instruction,debug_generation)
                           VALUES (%s,%s,%s,%s) RETURNING id""", (sid, "试跑 · " + question[:28], instruction,Json(generation_options())))
            cid = cur.fetchone()[0]
            cur.execute("INSERT INTO turns(chat_id,question,mode) VALUES (%s,%s,%s) RETURNING id",
                        (cid, question, mode))
            job = cur.fetchone()[0]
        cache.lpush("knowledge:pending", job)
        return redirect(f"/account/spaces/{sid}/{cid}/#latest", 303)
