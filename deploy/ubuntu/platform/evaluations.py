"""Compare pinned agents on the same rows, keeping expected answers out of model inputs."""
from flask import abort, g, jsonify, redirect, render_template, request
from psycopg2.extras import Json
from datasets import snapshot, authorized
from flows import reserve
from judge import DIMENSIONS
from rag_eval import register_rag_eval


def workflow_cost(steps):
    return sum(step.get("repeat",1) for step in steps)


def enqueue(cur, sid, did, targets, question, reference, start, count, grading="exact"):
    if grading not in ("exact","judge_v1"):
        abort(400,"评分方式无效。")
    name, rev, fields, rows, _ = snapshot(cur, sid, did)
    if not 1 <= len(targets) <= 2 or len(set(targets)) != len(targets):
        abort(400, "请选择一个或两个不同的评测对象。")
    if question == reference or not all(0 <= i < len(fields) for i in (question, reference)):
        abort(400, "请选择不同的输入列与标准答案列。")
    if not 1 <= count <= 10 or start < 1 or start + count - 1 > len(rows):
        abort(400, "请在数据集范围内选择连续的 1 至 10 行。")
    agents, workflows = [], []
    for slot, target in enumerate(targets):
        if target.startswith("flow/"):
            key, _, node = target.rpartition("/")
            cur.execute("""SELECT id,revision,name,steps FROM workflows WHERE space_id=%s
                           AND 'flow/'||id||'/'||revision=%s FOR SHARE""", (sid,key))
            flow = cur.fetchone()
            if not flow:
                abort(409,"工作流版本已变化，请刷新后重试。")
            fid, revision, title, steps = flow
            if node not in [str(i) for i in range(len(steps))]:
                abort(400,"评分节点无效。")
            if any(s.get("approval") for s in steps):
                abort(400,"自动评测仅支持无需人工审批的工作流。")
            if any(not authorized(cur,sid,did,s["agent"],s["version"]) for s in steps):
                abort(403)
            if any(w[1]==fid for w in workflows):
                abort(400,"同一工作流每次只能选择一个评分节点。")
            workflows.append((slot,fid,revision,title,steps,int(node)))
            continue
        cur.execute("""SELECT agent_id,version,mode FROM private_agent_versions
                       WHERE space_id=%s AND agent_id::text||'/'||version=%s""", (sid, target))
        config = cur.fetchone()
        if not config:
            abort(404)
        if not authorized(cur, sid, did, config[0], config[1]):
            abort(403)
        agents.append((slot,*config))
    judges = len(targets) if grading=="judge_v1" else 0
    reserve(cur, count * (judges + len(agents) + sum(workflow_cost(w[4]) for w in workflows)))
    cur.execute("""INSERT INTO evaluations(space_id,dataset_id,input_col,expected_col,start_row,sample_count,grading)
                   VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING id""", (sid,did,question,reference,start,count,grading))
    eid = cur.fetchone()[0]
    for number in range(start, start + count):
        row = rows[number - 1]
        if any(row[i] is None or not str(row[i]).strip() for i in (question, reference)):
            abort(400, f"第 {number} 行缺少输入或标准答案。")
        for slot in range(judges):
            cur.execute("INSERT INTO evaluation_judgments(evaluation_id,row_number,slot) VALUES (%s,%s,%s)",
                        (eid,number,slot))
        for slot,fid,revision,title,steps,node in workflows:
            cur.execute("""INSERT INTO workflow_runs(workflow_id,revision,steps,prompt,cost,dataset_id,
                           row_number,evaluation_id,eval_slot,eval_node,eval_name)
                           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                        (fid,revision,Json(steps),str(row[question]),workflow_cost(steps),did,
                         number,eid,slot,node,title))
        for slot, aid, version, mode in agents:
            cur.execute("""INSERT INTO conversations(space_id,title,agent_id,agent_version)
                           VALUES (%s,%s,%s,%s) RETURNING id""",
                        (sid, f"评测 #{eid} · {name} v{rev} · 第 {number} 行", aid, version))
            cid = cur.fetchone()[0]
            cur.execute("""INSERT INTO turns(chat_id,question,mode,dataset_id,row_number,evaluation_id,eval_slot)
                           VALUES (%s,%s,%s,%s,%s,%s,%s)""", (cid,str(row[question]),mode,did,number,eid,slot))
    return eid


def report(cur, sid, eid):
    cur.execute("""SELECT dataset_id,input_col,expected_col,start_row,sample_count,grading,ml_result
                   FROM evaluations WHERE space_id=%s AND id=%s""", (sid,eid))
    config = cur.fetchone()
    if not config:
        abort(404)
    did, question, reference, start, count, grading, ml = config
    if ml is not None:
        return dict(ml,id=eid,did=did,grading="classification",pending=0)
    name, rev, fields, rows, _ = snapshot(cur,sid,did)
    cur.execute("""SELECT t.row_number,t.question,t.answer,t.status,c.id,v.agent_id,v.version,v.name,
                          t.model_calls,NULL::jsonb,NULL::integer,t.eval_slot,t.id,NULL::text
                   FROM turns t JOIN conversations c ON c.id=t.chat_id JOIN private_agent_versions v
                   ON (v.space_id,v.agent_id,v.version)=(c.space_id,c.agent_id,c.agent_version)
                   WHERE c.space_id=%s AND t.evaluation_id=%s AND t.dataset_id=%s
                   UNION ALL
                   SELECT r.row_number,r.prompt,r.error,r.status,w.id,w.id,r.revision,r.eval_name,
                          NULL::jsonb,r.outputs,r.eval_node,r.eval_slot,r.id,r.steps->(r.eval_node)->>'name'
                   FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
                   WHERE w.space_id=%s AND r.evaluation_id=%s AND r.dataset_id=%s
                   ORDER BY 1,12,13""", (sid,eid,did,sid,eid,did))
    answers = cur.fetchall()
    judgments = {}
    if grading=="judge_v1":
        cur.execute("SELECT row_number,slot,status,verdict,calls FROM evaluation_judgments WHERE evaluation_id=%s",(eid,))
        judgments = {(n,i):(status,verdict,calls) for n,i,status,verdict,calls in cur.fetchall()}
    scores, cases = {}, {}
    pending = 0
    for number,prompt,answer,state,cid,aid,version,title,calls,outputs,node,slot,job,node_name in answers:
        expected = str(rows[number-1][reference]).strip()
        kind = "agent" if node is None else "flow"
        if kind == "flow":
            title = f"{title} · 第 {node+1} 步 {node_name}"
            calls = [call for output in outputs for call in output.get("calls",[])]
            if state == "done":
                selected = outputs[node]
                if selected["state"] == "done":
                    answer = selected["answer"]
                else:
                    state, answer = "skipped", "评分节点已跳过"
        score = scores.setdefault((kind,aid,version),dict(kind=kind,title=title,version=version,
                                  passed=0,errors=0,finished=0,calls=0,tokens=0,ms=0,missing=0,
                                  graded=0,judge_errors=0,judge_calls=0,judge_tokens=0,judge_ms=0,
                                  averages={key:0 for key in DIMENSIONS}))
        status,verdict,judge_calls = judgments.get((number,slot),("failed",None,[]))
        for call in judge_calls:
            score["judge_calls"] += 1
            score["judge_ms"] += call["ms"]
            if "total_tokens" not in call:
                score["judge_tokens"] = None
            elif score["judge_tokens"] is not None:
                score["judge_tokens"] += call["total_tokens"]
        if calls is None:
            score["missing"] += 1
        for call in calls or []:
            score["calls"] += 1
            score["ms"] += call["ms"]
            score["tokens"] += call.get("total_tokens",0)
            if "total_tokens" not in call:
                score["missing"] += 1
        case = cases.setdefault(number,dict(prompt=prompt,expected=expected,results=[],miss=False))
        if state in ("queued","running") or (state=="done" and status in ("queued","running")):
            pending += 1
            label = "等待结果"
        else:
            score["finished"] += 1
            if state != "done":
                score["errors"] += 1
                label = "执行失败"
            elif grading=="judge_v1":
                if status != "done":
                    score["judge_errors"] += 1
                    label = "裁判失败"
                else:
                    score["graded"] += 1
                    for key in DIMENSIONS:
                        score["averages"][key] += verdict[key]
                    if all(verdict[key]>=4 for key in DIMENSIONS):
                        score["passed"] += 1
                        label = "通过"
                    else:
                        label = "需改进"
            elif (answer or "").strip() == expected:
                score["passed"] += 1
                label = "通过"
            else:
                label = "不匹配"
            if label != "通过":
                case["miss"] = True
        case["results"].append(dict(cid=cid,answer=answer,label=label,calls=calls,job=job,outputs=outputs,
                                    verdict=verdict,judge_calls=judge_calls))
    for score in scores.values():
        score["averages"] = {k:round(v/score["graded"],2) for k,v in score["averages"].items()} if score["graded"] else {}
    return dict(id=eid,did=did,grading=grading,name=name,version=rev,input=fields[question],expected=fields[reference],
                count=count,start=start,scores=list(scores.values()),cases=cases,pending=pending)


def register_evaluations(bp, owned, database, cache, vector):
    register_rag_eval(bp, owned, database, vector)

    @bp.get("/<int:sid>/evaluations/<int:eid>/export")
    def export_evaluation(sid,eid):
        with database() as cur:
            owned(cur,sid)
            response = jsonify(report(cur,sid,eid))
        response.headers["Content-Disposition"] = f'attachment; filename="evaluation-{eid}.json"'
        return response

    @bp.get("/<int:sid>/evaluations")
    @bp.get("/<int:sid>/evaluations/<int:eid>")
    def evaluations(sid, eid=None):
        with database() as cur:
            space = owned(cur,sid)
            cur.execute("SELECT id,name FROM spaces WHERE owner=%s ORDER BY id DESC", (g.user,))
            spaces = cur.fetchall()
            cur.execute("""SELECT e.id,(CASE WHEN e.ml_result IS NULL THEN 'Agent · ' ELSE 'ML · ' END)||d.name,
                                  d.version,e.created AT TIME ZONE 'Asia/Shanghai'
                           FROM evaluations e JOIN dataset_versions d ON d.id=e.dataset_id
                           WHERE e.space_id=%s ORDER BY e.id DESC""", (sid,))
            history = cur.fetchall()
            if eid is None and history:
                eid = history[0][0]
            result = report(cur,sid,eid) if eid is not None else None
            cur.execute("""SELECT id,name,version,jsonb_array_length(records) FROM dataset_versions
                           WHERE space_id=%s ORDER BY id DESC""", (sid,))
            versions = cur.fetchall()
            did = request.args.get("dataset",type=int)
            if did is None and versions:
                did = result["did"] if result else versions[0][0]
            fields, agents, flows = [], [], []
            if did is not None:
                fields = snapshot(cur,sid,did)[2]
                cur.execute("""SELECT v.agent_id,v.version,v.name FROM dataset_grants a
                               JOIN private_agent_versions v USING(space_id,agent_id,version)
                               WHERE a.space_id=%s AND a.dataset_id=%s ORDER BY v.agent_id,v.version""", (sid,did))
                agents = cur.fetchall()
                grants = {(aid,rev) for aid,rev,_ in agents}
                cur.execute("SELECT id,name,revision,steps FROM workflows WHERE space_id=%s ORDER BY id DESC",(sid,))
                for fid,title,revision,steps in cur.fetchall():
                    if all(not s.get("approval") and (s["agent"],s["version"]) in grants for s in steps):
                        flows.append((fid,title,revision,steps,workflow_cost(steps)))
        return render_template("evaluations.html",space=space,spaces=spaces,versions=versions,did=did,
                               fields=fields,agents=agents,flows=flows,history=history,result=result)

    @bp.post("/<int:sid>/evaluations")
    def run_evaluation(sid):
        params = [request.form.get(key,type=int) for key in ("question","reference","start","count")]
        did = request.form.get("dataset",type=int)
        if did is None or None in params:
            abort(400,"请检查数据集、字段和行号。")
        with database() as cur:
            owned(cur,sid)
            eid = enqueue(cur,sid,did,request.form.getlist("target"),*params,grading=request.form.get("grading","exact"))
        cache.lpush("knowledge:pending","evaluation")
        return redirect(f"/account/spaces/{sid}/evaluations/{eid}",303)
