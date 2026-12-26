"""Private agent drafts and isolated test conversations."""
from flask import abort, jsonify, redirect, request
from psycopg2.extras import Json
from flows import reserve
from libraries import choices
from actions import TOOLS
import secrets


def generation_options(cur,sid):
    fmt=request.form.get("format","text")
    limit=request.form.get("max_tokens","")
    if fmt not in ("text","json") or limit and (not limit.isdecimal() or len(limit)>4 or not 128<=int(limit)<=4096):
        abort(400,"请检查输出格式和 Token 上限。")
    prompt=request.form.get("user_prompt","").strip()
    if len(prompt)>1500 or prompt and prompt.count("{{input}}")!=1:
        abort(400,"用户提示词必须包含一个 {{input}}，最多 1500 字。")
    temperature=request.form.get("temperature","")
    temp=request.form.get("temperature",type=float)
    k=request.form.get("top_k","3")
    if (temperature and (temp is None or not 0<=temp<=2)) or not k.isdecimal() or len(k)>2 or not 1<=int(k)<=10:
        abort(400,"温度范围为 0 至 2，检索片段数为 1 至 10。")
    selected=request.form.getlist("libraries")
    allowed={scope+str(i) for scope,group in choices(cur,sid).items() for i in group}
    if not set(selected)<=allowed:
        abort(409,"知识库不存在或权限已变化，请刷新后重新选择。")
    if selected and request.form["mode"]=="chat":
        abort(400,"已绑定知识库，请启用检索或取消勾选。")
    tools=request.form.getlist("tools")
    if not set(tools)<=TOOLS.keys():
        abort(400,"未知工具。")
    if "search" in tools and not selected or "file" in tools and not any(k.startswith("p") for k in selected):
        abort(400,"搜索工具需绑定知识库，文件工具需绑定私人库。")
    threshold=request.form.get("threshold",type=float) if "threshold" in request.form else 0
    if threshold is None or not 0<=threshold<=1:
        abort(400,"最低匹配分应介于 0 和 1。")
    return dict(tools=tools,threshold=threshold,rerank=request.form.get("rerank","yes")=="yes",format=fmt,max_tokens=int(limit) if limit else None,temperature=temp,user_prompt=prompt,
                libraries=selected,top_k=int(k))


def register_studio(bp, owned, database, cache):
    @bp.route("/<int:sid>/studio/<int:aid>", methods=["GET", "POST"])
    def studio_version(sid, aid):
        with database() as cur:
            owned(cur, sid)
            versions = []
            if aid:
                cur.execute("""SELECT version,name,mode,instruction,coalesce(generation->>'format','text'),
                               coalesce(generation->>'max_tokens',''),coalesce(generation->>'user_prompt',''),
                               coalesce(generation->>'temperature',''),coalesce(generation->>'top_k','3'),
                               coalesce(generation->'libraries','[]'),coalesce(generation->'tools','[]'),
                               coalesce(generation->>'threshold','0'),coalesce(generation->'rerank','true') FROM private_agent_versions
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
            draft.update(generation_options(cur,sid))
            draft["max_tokens"]=draft["max_tokens"] or ""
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
                           VALUES (%s,%s,%s,%s) RETURNING id""", (sid, "试跑 · " + question[:28], instruction,Json(generation_options(cur,sid))))
            cid = cur.fetchone()[0]
            cur.execute("INSERT INTO turns(chat_id,question,mode,stream_key) VALUES (%s,%s,%s,%s) RETURNING id",
                        (cid, question, mode,secrets.token_hex(16)))
            job = cur.fetchone()[0]
        cache.lpush("knowledge:pending", job)
        return redirect(f"/account/spaces/{sid}/{cid}/#latest", 303)
