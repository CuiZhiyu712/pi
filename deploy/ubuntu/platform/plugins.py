"""Admin-only, one-approval-per-call access to the fixed local engineering HTTP adapter."""
from time import monotonic
from flask import abort, g, redirect, render_template, request
from werkzeug.exceptions import HTTPException
from unified import admin_only, audit, navigation

# Never construct an HTTP path, query or body from a request or a database value.
TOOLS = {
    "mcp": ("MCP 服务目录", "resources", "统计工程内已配置和启用的 MCP 服务，不启动进程"),
    "studio": ("工程资源统计", "studio", "统计工程内的智能体、数据集和评测报告数量"),
    "ml": ("机器学习数据统计", "ml/datasets", "统计已导入的工程数据集数量"),
    "label": ("Label Studio", "ml/status", "检查标注平台连接"),
    "opik": ("Opik", "platforms/opik", "检查智能体实验平台连接"),
    "mlflow": ("MLflow", "ml/mlflow/status", "检查机器学习实验平台连接"),
}
RESULTS = {"ready": "已连接", "disabled": "未配置", "unauthenticated": "认证失败", "unavailable": "不可用"}


def register_plugins(bp, owned, database, native):
    @bp.get("/<int:sid>/plugins")
    def plugins(sid):
        admin_only()
        with database() as cur:
            context = navigation(cur, owned, sid)
            cur.execute("SELECT tool FROM space_plugins WHERE space_id=%s AND enabled", (sid,))
            enabled = {row[0] for row in cur.fetchall()}
            cur.execute("""SELECT id,tool,status,requested_by,reviewed_by,created AT TIME ZONE 'Asia/Shanghai',
                           summary,elapsed_ms,reviewed < now()-interval '1 minute' FROM plugin_calls
                           WHERE space_id=%s ORDER BY (status='waiting') DESC,id DESC LIMIT 30""", (sid,))
            calls = cur.fetchall()
        return render_template("plugins.html", **context, tools=TOOLS, enabled=enabled, calls=calls)

    @bp.post("/<int:sid>/plugins/<tool>")
    def manage_plugin(sid, tool):
        admin_only()
        action = request.form["action"]
        if tool not in TOOLS or action not in ("enable", "disable", "request", "approve", "reject"):
            abort(400, "未知工具或操作。")
        with database() as cur:
            owned(cur, sid)
            if action == "enable":
                cur.execute("""INSERT INTO space_plugins(space_id,tool,enabled) VALUES (%s,%s,true)
                               ON CONFLICT(space_id,tool) DO UPDATE SET enabled=true""", (sid, tool))
                audit(cur, sid, "plugin_enable", tool)
            else:
                cur.execute("SELECT enabled FROM space_plugins WHERE space_id=%s AND tool=%s FOR UPDATE", (sid,tool))
                if cur.fetchone() != (True,):
                    abort(409, "请先注册此工具。")
                job = change(cur, sid, tool, action)
                audit(cur, sid, "plugin_"+action, f"{tool}/{job}" if job else tool)
        if action == "approve":
            # Commit the unique claim before I/O. After interruption the outcome stays unknown.
            invoke(database, native, sid, tool, job)
        return redirect(f"/account/spaces/{sid}/plugins#requests", 303)


def change(cur, sid, tool, action):
    if action == "disable":
        cur.execute("UPDATE space_plugins SET enabled=false WHERE space_id=%s AND tool=%s", (sid,tool))
        cur.execute("""UPDATE plugin_calls SET status='rejected',reviewed_by=%s,reviewed=now(),summary='停用时撤销'
                       WHERE space_id=%s AND tool=%s AND status='waiting'""", (g.user,sid,tool))
        return None
    if action == "request":
        cur.execute("""INSERT INTO plugin_calls(space_id,tool,requested_by)
                       VALUES (%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id""", (sid,tool,g.user))
        row = cur.fetchone()
        if not row:
            abort(409, "此工具已有待审批请求。")
        return row[0]
    job = request.form.get("job", type=int)
    cur.execute("""UPDATE plugin_calls SET status=%s,reviewed_by=%s,reviewed=now()
                   WHERE space_id=%s AND tool=%s AND id=%s AND status='waiting'""",
                ("running" if action == "approve" else "rejected",g.user,sid,tool,job))
    if not cur.rowcount:
        abort(409, "请求不存在或已处理。")
    return job


def invoke(database, native, sid, tool, job):
    started = monotonic()
    try:
        response = native(TOOLS[tool][1])
        if tool == "studio":
            groups = [response[key] for key in ("agents", "datasets", "reports")]
            if not all(isinstance(group, list) for group in groups):
                raise ValueError()
            summary = "智能体 {} 个 · 数据集 {} 个 · 报告 {} 份".format(*(len(group) for group in groups))
        elif tool == "mcp":
            services=[r for r in response["resources"] if r["kind"]=="mcp"]
            summary=f"MCP 已启用 {sum(r['enabled'] is True for r in services)} / {len(services)}"
        elif tool == "ml":
            if not isinstance(response, list):
                raise ValueError()
            summary = f"工程数据集 {len(response)} 个"
        else:
            summary = RESULTS[response["kind"]]
        state = "done"
    except (HTTPException, OSError, ValueError, KeyError, TypeError):
        state, summary = "failed", "工程服务调用失败或响应格式异常，请检查连接。"
    elapsed = round((monotonic() - started)*1000)
    with database() as cur:
        cur.execute("""UPDATE plugin_calls SET status=%s,summary=%s,elapsed_ms=%s
                       WHERE space_id=%s AND tool=%s AND id=%s AND status='running'""",
                    (state,summary,elapsed,sid,tool,job))
        if cur.rowcount:
            audit(cur, sid, "plugin_"+state, f"{tool}/{job}")
