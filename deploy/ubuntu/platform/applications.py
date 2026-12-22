"""Versioned chat-only applications with independent bearer credentials and opt-in schedules."""
from hashlib import sha256
import re
import secrets
from flask import abort, g, redirect, render_template, request
from werkzeug.exceptions import TooManyRequests
from flows import reserve
from unified import audit, navigation


def register_apps(bp,owned,database):
    @bp.route("/<int:sid>/applications", methods=["GET","POST"])
    def applications(sid):
        token = None
        with database() as cur:
            ctx = navigation(cur,owned,sid)
            if request.method=="POST":
                action = request.form["action"]
                if action=="publish":
                    if request.form.get("reviewed")!="yes":
                        abort(400,"请确认版本与指令。")
                    cur.execute("""INSERT INTO published_apps(space_id,agent_id,version)
                        SELECT space_id,agent_id,version FROM private_agent_versions
                        WHERE space_id=%s AND mode='chat' AND agent_id||'/'||version=%s
                        ON CONFLICT(space_id,agent_id,version) DO UPDATE SET enabled=true
                        WHERE NOT published_apps.enabled RETURNING id""",(sid,request.form["target"]))
                    row=cur.fetchone()
                    if not row:
                        abort(409,"请选择未发布的纯对话版本。")
                    app_id=row[0]
                else:
                    app_id=request.form.get("app",type=int)
                    cur.execute("""SELECT agent_id,version FROM published_apps WHERE id=%s
                                   AND space_id=%s AND enabled FOR UPDATE""",(app_id,sid))
                    config=cur.fetchone()
                    if not config:
                        abort(404)
                    if action=="run":
                        job,cid=submit(cur,sid,app_id,config,request.form["question"],"web",request.form["nonce"])
                        return redirect(f"/account/spaces/{sid}/{cid}/#latest",303)
                    if action in ("token","revoke","disable"):
                        if action=="token":
                            cur.execute("SELECT token_hash IS NOT NULL FROM published_apps WHERE id=%s",(app_id,))
                            if cur.fetchone()[0]:
                                abort(409,"请先撤销旧令牌。")
                            token=secrets.token_urlsafe(32)
                        cur.execute("UPDATE published_apps SET token_hash=%s WHERE id=%s",
                                    (sha256(token.encode()).hexdigest() if token else None,app_id))
                        if action=="disable":
                            cur.execute("""UPDATE published_apps SET enabled=false,due=NULL,schedule=NULL,hours=NULL
                                           WHERE id=%s""",(app_id,))
                        cur.execute("""UPDATE turns SET status='cancelled',answer='应用或令牌已撤销'
                            FROM app_requests r WHERE turns.id=r.turn_id AND r.app=%s
                            AND (r.source LIKE 'api:%%' OR %s) AND turns.status IN ('queued','paused')""",
                            (app_id,action=="disable"))
                    elif action=="schedule":
                        hours=request.form.get("hours",type=int)
                        text=request.form["prompt"].strip()
                        if hours not in (0,1,24,168) or hours and not 1<=len(text)<=1000:
                            abort(400,"请检查周期和任务内容。")
                        cur.execute("""UPDATE published_apps SET hours=%s,schedule=%s,
                            due=now()+%s*interval '1 hour' WHERE id=%s""",
                            (hours or None,text if hours else None,hours or None,app_id))
                    else:
                        abort(400)
                audit(cur,sid,"app_"+action,app_id)
                if not token:
                    return redirect(request.path,303)
            cur.execute("""SELECT v.agent_id,v.version,v.name FROM private_agent_versions v
                           WHERE v.space_id=%s AND v.mode='chat' ORDER BY v.agent_id DESC,v.version DESC""",(sid,))
            versions=cur.fetchall()
            cur.execute("""SELECT p.id,v.name,p.version,p.token_hash IS NOT NULL,p.hours,p.schedule,
                           p.due AT TIME ZONE 'Asia/Shanghai' FROM published_apps p
                           JOIN private_agent_versions v USING(space_id,agent_id,version)
                           WHERE p.space_id=%s AND p.enabled ORDER BY p.id DESC""",(sid,))
            return render_template("applications.html",**ctx,apps=cur.fetchall(),versions=versions,
                                   token=token,issued=app_id if token else None,nonce=secrets.token_hex(16))


def submit(cur,sid,app_id,config,prompt,source,key):
    if not isinstance(prompt,str) or not 1<=len(prompt.strip())<=4000 or "\0" in prompt:
        abort(400)
    if not re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}",key):
        abort(400)
    cur.execute("""SELECT t.id,t.chat_id,t.question FROM app_requests r JOIN turns t ON t.id=r.turn_id
                   WHERE app=%s AND source=%s AND request_id=%s""",(app_id,source,key))
    existing=cur.fetchone()
    if existing:
        if existing[2]!=prompt.strip():
            abort(409)
        return existing[:2]
    reserve(cur,1)
    cur.execute("""INSERT INTO conversations(space_id,title,agent_id,agent_version)
                   VALUES (%s,%s,%s,%s) RETURNING id""",(sid,f"应用 #{app_id} · "+prompt[:25],*config))
    cid=cur.fetchone()[0]
    cur.execute("INSERT INTO turns(chat_id,mode,question) VALUES (%s,'chat',%s) RETURNING id",(cid,prompt.strip()))
    job=cur.fetchone()[0]
    cur.execute("INSERT INTO app_requests VALUES (%s,%s,%s,%s)",(app_id,key,job,source))
    audit(cur,sid,"app_run",f"{app_id}/{job}")
    return job,cid


def register_api(app,database):
    @app.post("/account/api/apps/<int:app_id>")
    @app.get("/account/api/apps/<int:app_id>/<int:job>")
    def app_api(app_id,job=None):
        bearer=re.fullmatch(r"Bearer ([A-Za-z0-9_-]{43})",request.headers.get("Authorization",""))
        if not bearer:
            abort(401)
        digest=sha256(bearer[1].encode()).hexdigest()
        source="api:"+digest
        with database() as cur:
            cur.execute("""SELECT p.space_id,s.owner,p.agent_id,p.version FROM published_apps p
                JOIN spaces s ON s.id=p.space_id JOIN portal_users u ON u.username=s.owner
                WHERE p.id=%s AND p.token_hash=%s AND p.enabled AND u.enabled
                AND u.role IN ('member','admin') FOR UPDATE OF p""",(app_id,digest))
            config=cur.fetchone()
            if not config:
                abort(401)
            sid,g.user,aid,version=config
            if job is None:
                body=request.get_json(silent=True)
                if not isinstance(body,dict):
                    abort(400)
                job,_=submit(cur,sid,app_id,(aid,version),body.get("question"),source,
                             request.headers.get("Idempotency-Key",""))
                return {"job":job},202
            cur.execute("""SELECT t.status,t.answer FROM app_requests r JOIN turns t ON t.id=r.turn_id
                           WHERE app=%s AND source=%s AND t.id=%s""",(app_id,source,job))
            result=cur.fetchone()
            if not result:
                abort(404)
            return {"status":result[0],"answer":result[1]}


def dispatch_due(database):
    with database() as cur:
        cur.execute("""SELECT p.id,p.space_id,s.owner,p.agent_id,p.version,p.schedule,p.due
            FROM published_apps p JOIN spaces s ON s.id=p.space_id JOIN portal_users u ON u.username=s.owner
            WHERE p.enabled AND p.due<=now() AND u.enabled AND u.role IN ('member','admin')
            ORDER BY p.due LIMIT 1 FOR UPDATE OF p SKIP LOCKED""")
        row=cur.fetchone()
        if not row:
            return
        app_id,sid,g.user,aid,version,prompt,due=row
        try:
            submit(cur,sid,app_id,(aid,version),prompt,"schedule",str(int(due.timestamp())))
        except TooManyRequests:
            cur.execute("UPDATE published_apps SET due=now()+interval '15 minutes' WHERE id=%s",(app_id,))
            audit(cur,sid,"schedule_delayed",app_id)
            return
        cur.execute("UPDATE published_apps SET due=now()+hours*interval '1 hour' WHERE id=%s",(app_id,))
