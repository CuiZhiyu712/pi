"""Space navigation and owner-checked access to the shared engineering service."""
from flask import abort, g, redirect, render_template, request
from concurrent.futures import ThreadPoolExecutor
from werkzeug.exceptions import HTTPException
from libraries import folders

TOOLS = {"conversation":"工程对话","studio":"工程智能体","agent-data":"Agent 数据与 Opik",
         "ml-data":"标注与 Label Studio","agent-evaluation":"Opik 实验",
         "ml-evaluation":"ML 实验与 MLflow","roadmap":"路线图","settings":"工程设置"}


def admin_only():
    if not g.admin:
        abort(403)


def audit(cur,sid,action,resource):
    cur.execute("INSERT INTO space_events(space_id,actor,action,resource) VALUES (%s,%s,%s,%s)",
                (sid,g.user,action,str(resource)))


def navigation(cur,owned,sid):
    space = owned(cur,sid)
    cur.execute("SELECT id,name FROM spaces WHERE owner=%s ORDER BY id DESC",(g.user,))
    return dict(space=space,spaces=cur.fetchall())


def register_unified(bp,owned,database,native):
    @bp.after_request
    def remember_space(response):
        sid = (request.view_args or {}).get("sid")
        if sid and request.method=="GET" and response.status_code==200 and response.mimetype=="text/html":
            response.set_cookie("__Host-space",str(sid),secure=True,httponly=True,samesite="Strict")
        return response

    @bp.get("/console")
    @bp.get("/overview")
    def landing():
        with database() as cur:
            cur.execute("SELECT id FROM spaces WHERE owner=%s ORDER BY id DESC",(g.user,))
            ids = [r[0] for r in cur.fetchall()]
        if not ids:
            return redirect("/account/spaces/")
        sid = request.cookies.get("__Host-space",type=int)
        return redirect(f"/account/spaces/{sid if sid in ids else ids[0]}/"+request.path.split("/")[-1])

    @bp.get("/<int:sid>/activity")
    def activity(sid):
        with database() as cur:
            owned(cur,sid)
            cur.execute("""WITH daily AS (
                SELECT (created AT TIME ZONE 'Asia/Shanghai')::date AS day,status
                FROM platform_runs WHERE space_id=%s AND created>now()-interval '8 days')
                SELECT to_char(d,'MM/DD'),count(status),count(*) FILTER(WHERE status='failed'),
                    count(*) FILTER(WHERE status IN ('queued','running','waiting','paused'))
                FROM generate_series((now() AT TIME ZONE 'Asia/Shanghai')::date-6,
                    (now() AT TIME ZONE 'Asia/Shanghai')::date,interval '1 day') d
                LEFT JOIN daily ON day=d GROUP BY d ORDER BY d""",(sid,))
            days=cur.fetchall()
            cur.execute("""SELECT count(*) FILTER(WHERE status='waiting'),
                           count(*) FILTER(WHERE status='failed' AND created>now()-interval '24 hours'),
                           count(*) FILTER(WHERE status IN ('queued','running') AND created<now()-interval '15 minutes')
                           FROM platform_runs WHERE space_id=%s""",(sid,))
            waiting,failed,late=cur.fetchone()
            return {"days":days,"waiting":waiting,"failed":failed,"late":late}

    @bp.get("/<int:sid>/find")
    def find_resources(sid):
        with database() as cur:
            owned(cur,sid)
            cur.execute("""SELECT label,path FROM (
              SELECT '对话 · '||title label,id||'/' path FROM conversations WHERE space_id=%s
              UNION ALL SELECT '智能体 · '||name,'?agent='||id FROM private_agents WHERE space_id=%s
              UNION ALL SELECT '工作流 · '||name,'flows/'||id FROM workflows WHERE space_id=%s
              UNION ALL SELECT '数据 · '||name||' v'||version,'datasets/'||id FROM dataset_versions WHERE space_id=%s
              UNION ALL SELECT '文档 · '||title,'data' FROM space_docs WHERE space_id=%s
              UNION ALL SELECT '评测 · #'||id,'evaluations/'||id FROM evaluations WHERE space_id=%s
              ) t WHERE strpos(lower(label),lower(%s))>0 ORDER BY label LIMIT 20""",
              (sid,)*6+(request.args.get("q","")[:100],))
            return {"items":cur.fetchall()}

    @bp.get("/<int:sid>/overview")
    def overview(sid):
        with database() as cur:
            ctx = navigation(cur,owned,sid)
            cur.execute("""SELECT (SELECT count(*) FROM private_agents WHERE space_id=%s),
                (SELECT count(*) FROM workflows WHERE space_id=%s),(SELECT count(*) FROM dataset_versions WHERE space_id=%s),
                (SELECT count(*) FROM evaluations WHERE space_id=%s)""",(sid,)*4)
            counts = cur.fetchone()
            cur.execute("""SELECT e.id,d.name,d.version,e.grading,e.ml_result IS NOT NULL,e.created AT TIME ZONE 'Asia/Shanghai'
                           FROM evaluations e JOIN dataset_versions d ON d.id=e.dataset_id
                           WHERE e.space_id=%s ORDER BY e.id DESC LIMIT 8""",(sid,))
            runs = cur.fetchall()
            cur.execute("SELECT id,name,version,jsonb_array_length(records) FROM dataset_versions WHERE space_id=%s ORDER BY id DESC LIMIT 6",(sid,))
            datasets = cur.fetchall()
            cur.execute("""WITH usage AS (
                SELECT '对话' AS kind,t.model_calls AS calls,t.created FROM turns t JOIN conversations c ON c.id=t.chat_id
                WHERE c.space_id=%s UNION ALL
                SELECT '工作流',o->'calls',r.created FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
                CROSS JOIN LATERAL jsonb_array_elements(r.outputs) o WHERE w.space_id=%s UNION ALL
                SELECT '模型裁判',j.calls,e.created FROM evaluation_judgments j JOIN evaluations e ON e.id=j.evaluation_id
                WHERE e.space_id=%s)
                SELECT kind,count(*),sum((item->>'total_tokens')::bigint),sum((item->>'ms')::bigint),
                  CASE WHEN count(item->>'prompt_tokens')=count(*) THEN sum((item->>'prompt_tokens')::bigint) END,
                  CASE WHEN count(item->>'completion_tokens')=count(*) THEN sum((item->>'completion_tokens')::bigint) END,
                  CASE WHEN count(item->>'prompt_cache_hit_tokens')=count(*) THEN sum((item->>'prompt_cache_hit_tokens')::bigint) END,
                  count(item->>'total_tokens')
                FROM usage CROSS JOIN LATERAL jsonb_array_elements(calls) item
                WHERE created>now()-interval '7 days' GROUP BY kind ORDER BY kind""",(sid,)*3)
            usage = cur.fetchall()
            cur.execute("""SELECT actor,action,resource,created AT TIME ZONE 'Asia/Shanghai' FROM (
                SELECT actor,action,resource,created FROM space_events WHERE space_id=%s UNION ALL
                SELECT actor,action,target,created FROM portal_audit WHERE actor=%s AND split_part(target,'/',1)=%s
                AND action IN ('data_grant','data_revoke')) events ORDER BY created DESC LIMIT 10""",(sid,g.user,str(sid)))
            events = cur.fetchall()
        return render_template("overview.html",**ctx,counts=counts,runs=runs,datasets=datasets,usage=usage,events=events)

    @bp.get("/<int:sid>/catalog")
    def catalog(sid):
        with database() as cur:
            ctx = navigation(cur,owned,sid)
            cur.execute("""SELECT d.id,d.name,d.version,jsonb_array_length(d.records),d.fields,
                        (SELECT count(*) FROM dataset_grants a WHERE a.dataset_id=d.id),
                        ARRAY(SELECT DISTINCT kind FROM resource_links l WHERE l.space_id=d.space_id
                              AND l.local_id=d.id AND kind IN ('ml','task','studio','annotation') ORDER BY kind),
                        ARRAY(SELECT id FROM evaluations e WHERE e.dataset_id=d.id ORDER BY id DESC)
                        FROM dataset_versions d WHERE space_id=%s ORDER BY d.id DESC""",(sid,))
            versions = cur.fetchall()
            cur.execute("SELECT count(*) FROM space_docs WHERE space_id=%s",(sid,))
            docs = cur.fetchone()[0]
            libraries=folders(cur,sid,g.user)
        return render_template("catalog.html",**ctx,versions=versions,docs=docs,libraries=libraries)

    @bp.get("/<int:sid>/console")
    def console(sid):
        admin_only()
        with database() as cur:
            ctx = navigation(cur,owned,sid)
            cur.execute("SELECT role,count(*) FROM portal_users WHERE enabled GROUP BY role")
            roles = cur.fetchall()
        def status(path):
            try:
                return native(path)["kind"]
            except (HTTPException,KeyError):
                return "unavailable"
        with ThreadPoolExecutor(max_workers=3) as pool:
            states = list(pool.map(status,["ml/status","platforms/opik","ml/mlflow/status"]))
        return render_template("console.html",**ctx,tools=TOOLS,states=states,roles=roles)

    @bp.get("/<int:sid>/tools/<tool>")
    def tools(sid,tool):
        admin_only()
        if tool not in TOOLS:
            abort(404)
        with database() as cur:
            context = navigation(cur,owned,sid)
        return render_template("tools.html",**context,tool=tool,tools=TOOLS)
