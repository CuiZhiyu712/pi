"""Explicit version sharing. Only recipients can accept a snapshot into their own space."""
from flask import abort,g,jsonify,redirect,render_template,request
from psycopg2.extras import Json
from bridge import lock,link
from datasets import snapshot
from evaluations import report
from unified import audit,navigation


def resources(cur,sid):
    cur.execute("""SELECT 'dataset',id,version,name FROM dataset_versions WHERE space_id=%s
                   UNION ALL SELECT 'agent',agent_id,version,name FROM private_agent_versions WHERE space_id=%s
                   UNION ALL SELECT 'report',e.id,d.version,d.name||' · 报告 #'||e.id
                   FROM evaluations e JOIN dataset_versions d ON d.id=e.dataset_id WHERE e.space_id=%s
                   ORDER BY 1,2 DESC,3 DESC""",(sid,)*3)
    return {f"{k}/{i}/{v}":(k,i,v,n) for k,i,v,n in cur.fetchall()}


def receive(cur,sid,share):
    lock(cur,sid)
    cur.execute("""SELECT r.space_id,r.kind,r.resource_id,r.version,r.title,s.owner
                   FROM resource_shares r JOIN spaces s ON r.space_id=s.id JOIN portal_users u ON s.owner=u.username
                   WHERE r.id=%s AND r.recipient=%s AND u.enabled AND u.role IN ('admin','member') FOR SHARE OF r""",
                (share,g.user))
    row = cur.fetchone()
    if not row:
        abort(404)
    source,kind,resource,v,title,sender = row
    if kind=="report":
        data = report(cur,source,resource)
        audit(cur,source,"下载报告",f"{resource} · {g.user}")
        response = jsonify(data)
        response.headers["Content-Disposition"] = f'attachment; filename="shared-report-{resource}.json"'
        return response
    ident = f"{source}/{resource}/{v}"
    category = "copy-"+kind
    cur.execute("SELECT local_id FROM resource_links WHERE space_id=%s AND kind=%s AND external_id=%s",
                (sid,category,ident))
    existing = cur.fetchone()
    if existing:
        local = existing[0]
    elif kind=="dataset":
        _,_,fields,records,_ = snapshot(cur,source,resource)
        cur.execute("SELECT count(*) FROM dataset_versions WHERE space_id=%s",(sid,))
        if cur.fetchone()[0]>=60:
            abort(409,"请改用有可用容量的空间。")
        cur.execute("""INSERT INTO dataset_versions(space_id,name,version,source,fields,records)
                       VALUES(%s,%s,1,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id""",
                    (sid,f"共享 {resource} · {title[:26]}",sender+" · "+ident,Json(fields),Json(records)))
        saved = cur.fetchone()
        if not saved:
            abort(409,"目标空间已有同名数据集。")
        local = saved[0]
    else:
        cur.execute("SELECT instruction FROM private_agent_versions WHERE space_id=%s AND agent_id=%s AND version=%s",
                    (source,resource,v))
        instruction = cur.fetchone()
        if not instruction:
            abort(404)
        cur.execute("SELECT count(*) FROM private_agents WHERE space_id=%s",(sid,))
        if cur.fetchone()[0]>=30:
            abort(409,"该空间的智能体已达上限。")
        name = f"共享 {resource}v{v} · {title[:24]}"
        cur.execute("INSERT INTO private_agents(space_id,name) VALUES (%s,%s) ON CONFLICT DO NOTHING RETURNING id",
                    (sid,name))
        saved = cur.fetchone()
        if not saved:
            abort(409,"目标空间已有同名智能体。")
        local = saved[0]
        cur.execute("""INSERT INTO private_agent_versions(space_id,agent_id,version,name,instruction,mode)
                       VALUES(%s,%s,1,%s,%s,'chat')""",(sid,local,name,instruction[0]))
    if not existing:
        link(cur,sid,category,ident,local,1,dict(sender=sender))
        audit(cur,source,"接收共享",f"{kind} {resource} v{v} · {g.user}")
    path = "agents" if kind=="agent" else f"datasets/{local}"
    return redirect(f"/account/spaces/{sid}/{path}",303)


def register_shares(bp,owned,database):
    @bp.route("/<int:sid>/shares",methods=["GET","POST"])
    def shares(sid):
        with database() as cur:
            ctx = navigation(cur,owned,sid)
            if request.method=="GET":
                cur.execute("""SELECT r.id,r.kind,r.title,r.version,s.owner FROM resource_shares r
                               JOIN spaces s ON r.space_id=s.id JOIN portal_users u ON u.username=s.owner
                               WHERE r.recipient=%s AND u.enabled AND u.role IN ('member','admin') ORDER BY r.id DESC""",(g.user,))
                inbox = cur.fetchall()
                cur.execute("SELECT id,kind,title,version,recipient FROM resource_shares WHERE space_id=%s ORDER BY id DESC",(sid,))
                return render_template("shares.html",**ctx,inbox=inbox,sent=cur.fetchall(),resources=resources(cur,sid))
            action = request.form["action"]
            share = request.form.get("share",type=int)
            if action=="receive":
                return receive(cur,sid,share)
            if action=="revoke":
                cur.execute("DELETE FROM resource_shares WHERE id=%s AND space_id=%s RETURNING recipient",(share,sid))
                removed = cur.fetchone()
                if not removed:
                    abort(404)
                audit(cur,sid,"撤销共享",f"#{share} · {removed[0]}")
            elif action=="grant" and request.form.get("confirmed")=="yes":
                lock(cur,sid)
                recipient = request.form["recipient"].strip()
                cur.execute("SELECT 1 FROM portal_users WHERE username=%s AND enabled AND role IN ('member','admin')",(recipient,))
                if not cur.fetchone() or recipient==g.user:
                    abort(400,"请选择其他已启用的成员或管理员账号。")
                item = resources(cur,sid).get(request.form["resource"])
                if not item:
                    abort(404)
                kind,i,v,title = item
                if kind=="report" and report(cur,sid,i)["pending"]:
                    abort(409,"请等待评测完成后再共享。")
                cur.execute("""INSERT INTO resource_shares(space_id,recipient,kind,resource_id,version,title)
                               VALUES(%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id""",
                            (sid,recipient,kind,i,v,title))
                if cur.fetchone():
                    audit(cur,sid,"共享资源",f"{kind} {i} v{v} → {recipient}")
            else:
                abort(400,"请确认共享范围。")
        return redirect(f"/account/spaces/{sid}/shares",303)
