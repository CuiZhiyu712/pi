"""Owner-scoped workflow graphs with pinned versions and durable approval barriers."""
import json
from time import monotonic
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from graph import configure, inputs, parents_of, schedule
from flask import abort, g, redirect, render_template, request
from psycopg2.extras import Json
from retrieval import evidence
from datasets import authorized


def reserve(cur, cost, *, continuing=None):
    user=continuing or g.user
    cur.execute("SELECT username FROM portal_users WHERE username=%s FOR UPDATE", (user,))
    cur.execute("""WITH tasks AS (
        SELECT t.units AS cost, t.status, t.created FROM turns t JOIN conversations c ON t.chat_id=c.id
        JOIN spaces s ON s.id=c.space_id WHERE s.owner=%s
        UNION ALL
        SELECT COALESCE(r.cost,jsonb_array_length(r.steps)),r.status,r.created FROM workflow_runs r
        JOIN workflows w ON w.id=r.workflow_id JOIN spaces s ON s.id=w.space_id WHERE s.owner=%s
        UNION ALL
        SELECT 1,j.status,e.created FROM evaluation_judgments j JOIN evaluations e ON e.id=j.evaluation_id
        JOIN spaces s ON s.id=e.space_id WHERE s.owner=%s)
        SELECT COALESCE(sum(cost) FILTER(WHERE created>now()-interval '24 hours'),0),
        count(*) FILTER(WHERE status IN ('queued','running')) FROM tasks""", (user,user,user))
    used, active = cur.fetchone()
    if continuing:
        return used+cost<=100
    if active or used + cost > 100:
        abort(429, "请等待当前任务完成。24 小时内对话、工作流节点及模型裁判共计最多 100 次。")


def register(bp, owned, list_agents, database, cache):
    @bp.get("/<int:sid>/flows")
    @bp.get("/<int:sid>/flows/<int:fid>")
    def flows(sid, fid=None):
        with database() as cur:
            space = owned(cur, sid)
            agents = list_agents(cur, sid)
            cur.execute("SELECT id,name FROM spaces WHERE owner=%s ORDER BY id DESC", (g.user,))
            spaces = cur.fetchall()
            cur.execute("SELECT id,name,revision,steps FROM workflows WHERE space_id=%s ORDER BY id DESC", (sid,))
            items = cur.fetchall()
            flow = next((item for item in items if item[0] == fid), None)
            history = []
            if fid is not None:
                if not flow:
                    abort(404)
                cur.execute("""SELECT id,revision,steps,prompt,outputs,status,error,created,waiting_node FROM workflow_runs
                               WHERE workflow_id=%s ORDER BY (status='waiting') DESC,id DESC LIMIT 10""", (fid,))
                history = cur.fetchall()
        return render_template("flows.html", space=space, spaces=spaces, agents=agents, flows=items, flow=flow, history=history)

    @bp.post("/<int:sid>/flows")
    def save_flow(sid):
        name = request.form["name"].strip()
        nodes = request.form.getlist("node")
        fid = request.form.get("fid", type=int)
        if not 1 <= len(name) <= 48 or not 1 <= len(nodes) <= 6:
            abort(400, "请填写工作流名称，并添加 1 至 6 个智能体。")
        with database() as cur:
            owned(cur, sid)
            cur.execute("SELECT id FROM spaces WHERE id=%s FOR UPDATE", (sid,))
            cur.execute("SELECT id,name,revision FROM workflows WHERE space_id=%s", (sid,))
            items = cur.fetchall()
            if any(item[1] == name and item[0] != fid for item in items):
                abort(409, "工作流名称已存在。")
            steps = []
            for node in nodes:
                cur.execute("""SELECT agent_id,version,name,mode FROM private_agent_versions
                               WHERE space_id=%s AND agent_id::text||'/'||version::text=%s""", (sid, node))
                row = cur.fetchone()
                if not row:
                    abort(404)
                steps.append(dict(zip(("agent", "version", "name", "mode"), row)))
            try:
                configure(steps, json.loads(request.form["rules"]) if "rules" in request.form else [{} for _ in steps])
            except (ValueError, RecursionError) as exc:
                abort(400, str(exc))
            if fid is None:
                if len(items) >= 30:
                    abort(409, "每个空间最多创建 30 条工作流。")
                cur.execute("INSERT INTO workflows(space_id,name,steps) VALUES (%s,%s,%s) RETURNING id",
                            (sid, name, Json(steps)))
                fid = cur.fetchone()[0]
            else:
                cur.execute("""UPDATE workflows SET name=%s,steps=%s,revision=revision+1
                               WHERE id=%s AND space_id=%s AND revision=%s""",
                            (name, Json(steps), fid, sid, request.form.get("revision", type=int)))
                if not cur.rowcount:
                    abort(409, "版本已变化，请刷新后再编辑。")
        return redirect(f"/account/spaces/{sid}/flows/{fid}", 303)

    @bp.post("/<int:sid>/flows/<int:fid>/run")
    def run_flow(sid, fid):
        prompt = request.form["prompt"].strip()
        if not 1 <= len(prompt) <= 4000:
            abort(400, "请输入 1 至 4000 字的任务。")
        with database() as cur:
            owned(cur, sid)
            cur.execute("SELECT revision,steps FROM workflows WHERE id=%s AND space_id=%s FOR SHARE", (fid, sid))
            row = cur.fetchone()
            if not row:
                abort(404)
            if row[0] != request.form.get("revision", type=int):
                abort(409, "请刷新后运行最新版本。")
            steps = row[1]
            if request.form.get("single"):
                index = request.form.get("single", type=int)
                if index is None or not 0 <= index < len(steps):
                    abort(400, "无效的调试节点。")
                step = steps[index]
                mapping = step.get("mapping", "")
                for parent in parents_of(steps, index):
                    mapping = mapping.replace("{{%d}}" % (parent+1), "{{input}}")
                steps = [dict(step, parents=[], mapping=mapping, debug=index+1)]
            cost = sum(step.get("repeat", 1) for step in steps)
            reserve(cur, cost)
            cur.execute("SELECT count(*) FROM workflow_runs WHERE workflow_id=%s AND status='waiting'", (fid,))
            if cur.fetchone()[0] >= 5:
                abort(409, "请先处理该工作流的待审批任务。")
            cur.execute("""INSERT INTO workflow_runs(workflow_id,revision,steps,prompt,cost)
                           VALUES (%s,%s,%s,%s,%s) RETURNING id""", (fid, row[0], Json(steps), prompt, cost))
            job = cur.fetchone()[0]
        cache.lpush("knowledge:pending", job)
        return redirect(f"/account/spaces/{sid}/flows/{fid}#runs", 303)

    @bp.post("/<int:sid>/flows/<int:fid>/review/<int:job>")
    def review(sid, fid, job):
        decision = request.form["decision"]
        if decision not in ("approve", "reject"):
            abort(400, "审批操作无效。")
        with database() as cur:
            owned(cur, sid)
            cur.execute("""SELECT r.status,r.waiting_node,r.outputs,r.created>now()-interval '24 hours'
                           FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
                           WHERE r.id=%s AND w.id=%s AND w.space_id=%s FOR UPDATE OF r""", (job, fid, sid))
            row = cur.fetchone()
            if not row:
                abort(404)
            state, index, outputs, recent = row
            if state != "waiting" or request.form.get("index", type=int) != index:
                abort(409, "审批已处理或节点已变化，请刷新。")
            if decision == "approve":
                if not recent:
                    abort(409, "运行已超过 24 小时，请拒绝后重新运行。")
                reserve(cur, 0)
            outputs[index].update(state="approved" if decision == "approve" else "rejected", reviewer=g.user)
            cur.execute("""UPDATE workflow_runs SET status=%s,waiting_node=NULL,outputs=%s WHERE id=%s""",
                        ("queued" if decision == "approve" else "rejected", Json(outputs), job))
            cur.execute("INSERT INTO portal_audit(actor,action,target) VALUES (%s,%s,%s)",
                        (g.user, "workflow_" + decision, f"{job}/{index}"))
        if decision == "approve":
            cache.lpush("knowledge:pending", job)
        return redirect(f"/account/spaces/{sid}/flows/{fid}#runs", 303)


def process_flow(database, vector, generate):
    with database() as cur:
        cur.execute("""SELECT r.id,w.space_id,r.steps,r.prompt,r.outputs,r.dataset_id FROM workflow_runs r
                       JOIN workflows w ON w.id=r.workflow_id WHERE r.status='queued'
                       ORDER BY r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED""")
        row = cur.fetchone()
        if not row:
            return False
        job, sid, steps, prompt, results, dataset = row
        cur.execute("UPDATE workflow_runs SET status='running' WHERE id=%s", (job,))
    if not results:
        results = [{"state": "pending"} for _ in steps]

    def save(state, waiting=None, error=None):
        with database() as cur:
            cur.execute("""UPDATE workflow_runs SET status=%s,waiting_node=%s,outputs=%s,error=%s
                           WHERE id=%s""", (state, waiting, Json(results), error, job))

    def execute(i):
        started = monotonic()
        step = steps[i]
        source = inputs(steps, results, i, prompt)
        question = source
        if parents_of(steps, i) and not step.get("mapping"):
            question = f"任务：{prompt}\n上游结果：{source}"
        output = dict(results[i])
        output["input"] = question[:4000]
        output["calls"] = []
        rounds = []
        try:
            for _ in range(step.get("repeat", 1)):
                with database() as cur:
                    cur.execute("""SELECT v.instruction,v.generation,s.owner FROM private_agent_versions v JOIN spaces s ON v.space_id=s.id
                                   JOIN portal_users u ON u.username=s.owner WHERE v.space_id=%s AND v.agent_id=%s
                                   AND v.version=%s AND u.enabled AND u.role IN ('member','admin')""",
                                (sid, step["agent"], step["version"]))
                    config = cur.fetchone()
                    if not config or not authorized(cur, sid, dataset, step["agent"], step["version"]):
                        raise PermissionError()
                    docs = []
                    if step["mode"] != "chat" and step.get("kind") != "merge":
                        query = source[:4000] if step.get("mapping") or step.get("kind") == "retrieve" or any(steps[p].get("kind")=="supervisor" for p in parents_of(steps,i)) else prompt
                        docs = evidence(cur, query, vector, space_id=sid,mode=step["mode"],actor=config[2],options=config[1])
                        if not docs:
                            raise LookupError()
                if step.get("kind") == "retrieve":
                    rounds.append("\n".join(f"{title}：{body}" for title, body in docs)[:6000])
                    break
                if step.get("kind") == "merge":
                    rounds.append(source[:6000])
                    break
                previous = f"\n上一轮草稿，请根据任务改进：{rounds[-1][:6000]}" if rounds else ""
                if step.get("kind")=="supervisor" and not step.get("debug"):
                    workers={str(j+1):node["name"] for j,node in enumerate(steps) if i in parents_of(steps,j)}
                    rule="\n你是主管。为以下每个节点各分配一个具体子任务。只输出 JSON 对象，键为节点编号字符串，值为不超过 1500 字的子任务。"+json.dumps(workers,ensure_ascii=False)
                    plan=generate(question,[],config[0]+rule,calls=output["calls"],scope=(sid,"flow",job),
                                  options=dict(config[1],format="json",user_prompt=""))
                    tasks=json.loads(plan)
                    if not isinstance(tasks,dict) or tasks.keys()!=workers.keys() or not all(
                            isinstance(v,str) and v.strip() and len(v)<=1500 for v in tasks.values()):
                        raise ValueError("Invalid assignments")
                    output["assignments"]=tasks
                    rounds.append(plan)
                    break
                rounds.append(generate(question + previous, docs, config[0], calls=output["calls"], scope=(sid,"flow",job),options=config[1]))
                if step.get("stop") and step["stop"].casefold() in rounds[-1].casefold():
                    output["early"]=True
                    break
            output.update(state="done", answer=rounds[-1], drafts=rounds[:-1], sources=[title for title, _ in docs])
        except Exception as exc:
            print("Workflow failed", job, i, type(exc).__name__, flush=True)
            message = "当前节点未检索到资料" if type(exc) is LookupError else "节点执行失败，请检查权限或模型服务"
            skip=step.get("failure")=="skip" and not isinstance(exc,PermissionError)
            output.update(state="skipped" if skip else "failed",error=message,drafts=rounds)
        output["elapsed_ms"] = round((monotonic() - started)*1000)
        return output

    capacity = 2
    active = {}
    with ThreadPoolExecutor(max_workers=capacity) as pool:
        while True:
            ready, waiting = schedule(steps, results, prompt)
            if waiting is not None and not active:
                results[waiting]["state"] = "waiting"
                save("waiting", waiting)
                break
            if not ready and not active:
                save("done")
                break
            # Do not admit new work across a review barrier. Already running siblings drain first.
            if waiting is None and ready:
                launch = ready[:capacity-len(active)]
                for i in launch:
                    results[i]["state"] = "running"
                save("running")
                for i in launch:
                    active[pool.submit(execute, i)] = i
            finished, _ = wait(active, return_when=FIRST_COMPLETED)
            for future in finished:
                results[active.pop(future)] = future.result()
            if any(result["state"] == "failed" for result in results):
                # Preserve all calls and completed outputs for checkpoint retry.
                for future, i in active.items():
                    results[i] = future.result()
                save("failed", error="执行中断，未启动的节点已停止。")
                break
            save("running")
    return True
