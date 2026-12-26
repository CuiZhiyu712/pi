"""Read native jobs together and serialize owner actions with the queue consumers."""
from secrets import token_hex
from flask import abort, redirect, render_template, request
from psycopg2.extras import Json
from redis.exceptions import RedisError
from actions import TOOLS
from flows import reserve
from unified import audit, navigation

KINDS = {"turn": "对话", "flow": "工作流", "judge": "模型裁判"}
STATES = {"queued": "排队中", "running": "运行中", "waiting": "待审批", "paused": "已暂停",
          "done": "已完成", "failed": "失败", "cancelled": "已取消", "rejected": "已拒绝",
          "skipped": "已跳过"}
PAGE = 20


def register_runs(bp, owned, database, cache):
    @bp.get("/<int:sid>/runs/metrics")
    def run_metrics(sid):
        days = request.args.get("days", "7")
        if days not in ("1", "7", "30"):
            abort(400, "请选择 1、7 或 30 天。")
        with database() as cur:
            context = navigation(cur, owned, sid)
            report = execution_metrics(cur, sid, int(days))
        return render_template("run_metrics.html", **context, **report, tools=TOOLS, days=int(days))

    @bp.get("/<int:sid>/runs")
    def runs(sid):
        kind = request.args.get("kind", "")
        status = request.args.get("status", "")
        page = request.args.get("page", 1, type=int)
        if (kind and kind not in KINDS) or (status and status not in STATES) or not 1 <= page <= 100000:
            abort(400)
        with database() as cur:
            context = navigation(cur, owned, sid)
            cur.execute("""SELECT p.*,d.version AS dataset_version,a.parent,b.child,ar.app,
                           p.created AT TIME ZONE 'Asia/Shanghai' AS local_time,
                           p.created>now()-interval '24 hours' AS recent
                           FROM platform_runs p
                           LEFT JOIN app_requests ar ON p.kind='turn' AND ar.turn_id=p.job_id
                           LEFT JOIN dataset_versions d ON d.space_id=p.space_id AND d.id=p.dataset_id
                           LEFT JOIN run_retries a ON (a.space_id,a.kind,a.child)=(p.space_id,p.kind,p.job_id)
                           LEFT JOIN run_retries b ON (b.space_id,b.kind,b.parent)=(p.space_id,p.kind,p.job_id)
                           WHERE p.space_id=%s AND (%s='' OR p.kind=%s) AND (%s='' OR p.status=%s)
                           ORDER BY p.created DESC,p.kind,p.job_id DESC LIMIT %s OFFSET %s""",
                        (sid, kind, kind, status, status, PAGE+1, (page-1)*PAGE))
            names = [col.name for col in cur.description]
            items = [dict(zip(names, row)) for row in cur.fetchall()]
        for item in items[:PAGE]:
            describe(item)
        return render_template("runs.html", **context, kinds=KINDS, states=STATES, items=items[:PAGE],
                               more=len(items)>PAGE, page=page, kind=kind, status=status)

    @bp.post("/<int:sid>/runs/<kind>/<int:job>")
    def control_run(sid, kind, job):
        action = request.form["action"]
        with database() as cur:
            owned(cur, sid)
            result, changed = control(cur, sid, kind, job, action, request.form["revision"],
                                      request.form.get("confirmed") == "yes")
            if not changed:
                return redirect(f"/account/spaces/{sid}/runs#{kind}-{result}", 303)
            audit(cur, sid, "run_"+action, f"{kind}/{job}" + (f" → {result}" if action=="retry" else ""))
        if action in ("resume", "retry"):
            try:
                cache.lpush("knowledge:pending", result)
            except RedisError:
                # The worker also polls PostgreSQL. The enqueue has already committed.
                pass
        return redirect(f"/account/spaces/{sid}/runs#{kind}-{result}", 303)


def execution_metrics(cur, sid, days):
    """Count terminal attempts, keeping tool outcomes independent of answer generation."""
    cur.execute("""WITH jobs AS (
        SELECT 'turn' AS kind,c.agent_id AS resource,c.agent_version AS version,
               coalesce(v.name,'默认助手') AS name,
               t.status='done' AND length(btrim(t.answer))>0
                 AND (t.mode='chat' OR cardinality(t.sources)>0) AS complete
        FROM turns t JOIN conversations c ON c.id=t.chat_id
        LEFT JOIN private_agent_versions v ON (v.space_id,v.agent_id,v.version)=
                                             (c.space_id,c.agent_id,c.agent_version)
        WHERE c.space_id=%s AND t.created>now()-%s*interval '1 day'
          AND t.status IN ('done','failed') AND c.debug_instruction IS NULL
        UNION ALL
        SELECT 'flow',w.id,r.revision,w.name,
               r.status='done' AND r.outputs @> '[{"state":"done"}]'
                 AND NOT EXISTS (SELECT FROM jsonb_array_elements(r.outputs) o WHERE o ? 'error')
        FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
        WHERE w.space_id=%s AND r.created>now()-%s*interval '1 day'
          AND r.status IN ('done','failed') AND NOT (r.steps->0 ? 'debug'))
        SELECT kind,resource,version,name,count(*) FILTER(WHERE complete),count(*)
        FROM jobs GROUP BY kind,resource,version,name ORDER BY kind,name,resource,version DESC""",
        (sid, days, sid, days))
    tasks = cur.fetchall()
    cur.execute("""SELECT entry->>'tool',count(*) FILTER(WHERE entry->>'outcome'='returned'),
                   count(*) FILTER(WHERE entry->>'outcome'='empty'),count(*),
                   percentile_disc(0.95) WITHIN GROUP (ORDER BY (entry->>'ms')::bigint)
                   FROM turns t JOIN conversations c ON c.id=t.chat_id
                   CROSS JOIN LATERAL jsonb_array_elements(t.trace) entry
                   WHERE c.space_id=%s AND t.created>now()-%s*interval '1 day'
                     AND c.debug_instruction IS NULL AND entry ? 'tool'
                     AND entry->>'outcome' IN ('returned','empty','failed')
                   GROUP BY 1 ORDER BY 4 DESC,1""", (sid, days))
    calls = cur.fetchall()
    return dict(tasks=tasks, calls=calls, completed=sum(row[4] for row in tasks),
                attempts=sum(row[5] for row in tasks), succeeded=sum(row[1]+row[2] for row in calls),
                invoked=sum(row[3] for row in calls))


def describe(item):
    calls = item["calls"] or []
    if item["outputs"]:
        calls = [call for output in item["outputs"] for call in output.get("calls", [])]
    item["models"] = sorted({call["model"] for call in calls if call.get("model")})
    for metric in ("total_tokens", "ms"):
        item[metric] = sum(c[metric] for c in calls) if calls and all(metric in c for c in calls) else None
    if item["evaluation_id"]:
        item["path"] = f"evaluations/{item['evaluation_id']}"
    elif item["kind"] == "turn":
        item["path"] = f"{item['resource_id']}/#latest"
    else:
        item["path"] = f"flows/{item['resource_id']}#runs"


def control(cur, sid, kind, job, action, revision, confirmed):
    if kind == "turn":
        cur.execute("""SELECT t.id FROM turns t JOIN conversations c ON c.id=t.chat_id
                       WHERE c.space_id=%s AND t.id=%s AND t.evaluation_id IS NULL FOR UPDATE OF t""", (sid, job))
    elif kind == "flow":
        cur.execute("""SELECT r.id FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
                       WHERE w.space_id=%s AND r.id=%s AND r.evaluation_id IS NULL FOR UPDATE OF r""", (sid, job))
    else:
        abort(404)
    if not cur.fetchone():
        abort(404)
    cur.execute("""SELECT status,revision,resource_id,created>now()-interval '24 hours',units,outputs
                   FROM platform_runs WHERE space_id=%s AND kind=%s AND job_id=%s""", (sid, kind, job))
    state, current, resource, recent, units, outputs = cur.fetchone()
    targets = {("pause","queued"): "paused", ("resume","paused"): "queued",
               ("cancel","paused"): "cancelled", ("cancel","queued"): "cancelled",
               ("retry","failed"): "queued"}
    target = targets.get((action, state))
    if not target or revision != current:
        abort(409, "任务状态已变化，请刷新后再操作。")
    if action == "retry":
        if kind == "turn":
            cur.execute("SELECT 1 FROM app_requests WHERE turn_id=%s", (job,))
            if cur.fetchone():
                abort(409, "应用请求请回到应用页面重新提交。")
        if not confirmed:
            abort(400, "请先核对上次请求的计费和结果。")
        cur.execute("SELECT child FROM run_retries WHERE space_id=%s AND kind=%s AND parent=%s", (sid, kind, job))
        existing = cur.fetchone()
        if existing:
            return existing[0], False
    if target == "queued":
        if action == "resume" and not recent:
            abort(409, "已超过 24 小时，请取消并重新提交。")
        reserve(cur, units if action == "retry" else 0)
        if kind == "turn":
            cur.execute("SELECT 1 FROM turns WHERE chat_id=%s AND id>%s LIMIT 1", (resource, job))
            if cur.fetchone():
                abort(409, "对话已有后续消息，请重新提问。")
        else:
            cur.execute("SELECT count(*) FROM workflow_runs WHERE workflow_id=%s AND status='waiting'", (resource,))
            if cur.fetchone()[0] >= 5:
                abort(409, "请先处理待审批的工作流。")
    if action == "retry":
        return retry(cur, sid, kind, job, outputs), True
    if kind == "turn":
        answer = {"paused": "已暂停，请在运行中心恢复或取消。", "cancelled": "任务已取消。"}.get(target)
        cur.execute("UPDATE turns SET status=%s,answer=%s WHERE id=%s", (target, answer, job))
    else:
        cur.execute("UPDATE workflow_runs SET status=%s WHERE id=%s", (target, job))
    return job, True


def retry(cur, sid, kind, job, outputs):
    if kind == "turn":
        # Keep private chat features on retries without reusing cached partial text.
        cur.execute("""INSERT INTO turns(chat_id,question,mode,dataset_id,row_number,stream_key)
                       SELECT chat_id,question,mode,dataset_id,row_number,
                              CASE WHEN stream_key IS NOT NULL THEN %s END
                       FROM turns WHERE id=%s RETURNING id""", (token_hex(16),job))
    else:
        # Copy outputs for scheduling, but keep previous model usage on the original execution.
        checkpoint = []
        for output in outputs:
            if output["state"] in ("done","skipped"):
                checkpoint.append({k:v for k,v in output.items() if k!="calls"})
            elif output["state"] == "running" or output.get("drafts"):
                abort(409, "节点执行结果不确定或已有部分草稿，请核对后另建任务。")
            else:
                checkpoint.append({"state": "pending"})
        cur.execute("""INSERT INTO workflow_runs(workflow_id,revision,steps,prompt,cost,dataset_id,row_number,outputs)
                       SELECT workflow_id,revision,steps,prompt,cost,dataset_id,row_number,%s
                       FROM workflow_runs WHERE id=%s RETURNING id""", (Json(checkpoint), job))
    child = cur.fetchone()[0]
    # The insert trigger initially pins today's route. Retries must use the original snapshot.
    cur.execute("""UPDATE model_snapshots AS child
                   SET model=parent.model,fallback=parent.fallback,max_tokens=parent.max_tokens
                   FROM model_snapshots AS parent
                   WHERE child.space_id=parent.space_id AND child.kind=parent.kind
                     AND child.space_id=%s AND child.kind=%s AND child.job=%s AND parent.job=%s""",
                (sid,kind,child,job))
    cur.execute("INSERT INTO run_retries(space_id,kind,parent,child) VALUES (%s,%s,%s,%s)", (sid, kind, job, child))
    return child
