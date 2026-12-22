"""Owner-scoped side-by-side results, independent human reviews and regression snapshots."""
import re
from flask import abort, g, redirect, render_template, request
from datasets import save_version, snapshot
from evaluations import report
from unified import audit, navigation


def samples(result, records, question, reference, slot):
    """Map results back to immutable source rows before comparing or exporting."""
    rows = {}
    if result["grading"] == "classification":
        if slot != 0:
            abort(400)
        index = {f'd{result["did"]}-r{n}':n for n in range(1,len(records)+1)}
        for key, truth, prediction in result["rows"]:
            n = index.get(key)
            if not n or n in rows:
                abort(409,"分类样本编号无法唯一对应数据版本。")
            rows[n] = dict(prompt=records[n-1][question],expected=truth,answer=prediction,
                           passed=truth==prediction,label="通过" if truth==prediction else "不匹配")
    else:
        if result["pending"] or slot not in range(len(result["scores"])):
            abort(409,"请选择已完成的实验对象。")
        for n, case in result["cases"].items():
            if slot >= len(case["results"]):
                abort(409,"样本结果不完整。")
            item = case["results"][slot]
            rows[n] = dict(prompt=case["prompt"],expected=case["expected"],answer=item["answer"],
                           passed=item["label"]=="通过",label=item["label"],verdict=item["verdict"])
    if not rows or len(rows)!=result["count"]:
        abort(409,"样本结果不完整。")
    return dict(sorted(rows.items()))


def citations(rows, sources):
    eligible = 0
    cited = 0
    for n,count in sources:
        if not count or n not in rows:
            continue
        eligible += 1
        markers = re.findall(r"\[([1-9][0-9]{0,4})\]",rows[n]["answer"] or "")
        rows[n]["cited"] = any(int(marker)<=count for marker in markers)
        cited += rows[n]["cited"]
    return (cited,eligible) if eligible else None


def experiment(cur,sid,eid,slot):
    result = report(cur,sid,eid)
    cur.execute("SELECT input_col,expected_col,start_row,sample_count FROM evaluations WHERE space_id=%s AND id=%s",
                (sid,eid))
    question, reference, start, count = cur.fetchone()
    dataset = snapshot(cur,sid,result["did"])
    rows = samples(result,dataset[3],question,reference,slot)
    cur.execute("""SELECT row_number,passed,reason,reviewer,reviewed AT TIME ZONE 'Asia/Shanghai'
                   FROM sample_reviews WHERE evaluation_id=%s AND slot=%s""",(eid,slot))
    for n, passed, reason, actor, date in cur.fetchall():
        if n in rows:
            rows[n]["review"] = dict(passed=passed,reason=reason,actor=actor,date=date)
    coverage = None
    if result["grading"]=="classification":
        labels = [result["title"]]
        stats = f'宏平均 F1 {result["macro"]:.3f}'
    else:
        labels = [f'{s["title"]} v{s["version"]}' for s in result["scores"]]
        score = result["scores"][slot]
        stats = f'{score["calls"]} 次调用 · 累计 {score["ms"]} ms' if score["calls"] else "无调用明细"
        cur.execute("""SELECT t.row_number,cardinality(t.sources) FROM turns t JOIN conversations c ON c.id=t.chat_id
                       WHERE c.space_id=%s AND t.evaluation_id=%s AND t.eval_slot=%s AND t.status='done'
                       UNION ALL
                       SELECT r.row_number,jsonb_array_length(r.outputs->(r.eval_node)->'sources')
                       FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
                       WHERE w.space_id=%s AND r.evaluation_id=%s AND r.eval_slot=%s AND r.status='done'
                       AND coalesce(r.steps->(r.eval_node)->>'kind','') NOT IN ('retrieve','merge')""",
                    (sid,eid,slot,sid,eid,slot))
        coverage = citations(rows,cur.fetchall())
    return dict(id=eid,slot=slot,labels=labels,title=labels[slot],stats=stats,rows=rows,dataset=dataset,
                did=result["did"],grading=result["grading"],scope=(question,reference,start,count),coverage=coverage,
                passed=sum(row["passed"] for row in rows.values()),failures=failed_rows(rows))


def failed_rows(rows):
    return [n for n,row in rows.items() if not row.get("review",row)["passed"]]


def differences(left,right):
    a,b = left["rows"],right["rows"]
    if (left["did"]!=right["did"] or left["grading"]!=right["grading"] or left["scope"]!=right["scope"]
            or a.keys()!=b.keys() or any(a[n]["expected"]!=b[n]["expected"] or a[n]["prompt"]!=b[n]["prompt"] for n in a)):
        abort(409,"请选择相同数据版本、字段、样本、标准答案与评分规则的实验。")
    return {n for n in a if a[n]["answer"]!=b[n]["answer"] or a[n]["label"]!=b[n]["label"]
            or a[n].get("verdict")!=b[n].get("verdict")}


def register_experiments(bp,owned,database):
    @bp.get("/<int:sid>/experiments/<int:eid>")
    def experiments(sid,eid):
        with database() as cur:
            ctx = navigation(cur,owned,sid)
            left = experiment(cur,sid,eid,request.args.get("slot",0,type=int))
            cur.execute("""SELECT id,created AT TIME ZONE 'Asia/Shanghai' FROM evaluations
                           WHERE space_id=%s AND dataset_id=%s AND input_col=%s AND expected_col=%s
                           AND start_row=%s AND sample_count=%s
                           AND (CASE WHEN ml_result IS NULL THEN grading ELSE 'classification' END)=%s
                           ORDER BY id DESC""",(sid,left["did"],*left["scope"],left["grading"]))
            options = cur.fetchall()
            other = request.args.get("other",type=int)
            right = experiment(cur,sid,other,request.args.get("target",0,type=int)) if other else None
            changed = differences(left,right) if right else set()
            rows = [n for n in left["rows"] if not request.args.get("diff") or not right or n in changed]
            page = request.args.get("page",1,type=int)
            pages = max(1,(len(rows)+9)//10)
            if page not in range(1,pages+1):
                abort(404)
            params = request.args.to_dict()
            params.pop("page",None)
        return render_template("experiments.html",**ctx,left=left,right=right,options=options,
                               changed=changed,numbers=rows[(page-1)*10:page*10],page=page,pages=pages,params=params)

    @bp.post("/<int:sid>/experiments/<int:eid>/review")
    def review_sample(sid,eid):
        slot = request.form.get("slot",type=int)
        n = request.form.get("number",type=int)
        decision = request.form["decision"]
        reason = request.form["reason"].strip()
        if decision not in ("pass","fail") or not 1<=len(reason)<=500 or "\x00" in reason:
            abort(400,"请选择复核结果并填写 1 至 500 字的理由。")
        with database() as cur:
            owned(cur,sid)
            left = experiment(cur,sid,eid,slot)
            if n not in left["rows"]:
                abort(404)
            cur.execute("""INSERT INTO sample_reviews(evaluation_id,row_number,slot,passed,reason,reviewer)
                           VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT (evaluation_id,row_number,slot)
                           DO UPDATE SET passed=excluded.passed,reason=excluded.reason,
                                         reviewer=excluded.reviewer,reviewed=now()""",(eid,n,slot,decision=="pass",reason,g.user))
            audit(cur,sid,"复核样本",f"{eid}/{slot}/{n}/{decision}")
            page = list(left["rows"]).index(n)//10+1
        return redirect(f"/account/spaces/{sid}/experiments/{eid}?slot={slot}&page={page}#row{n}",303)

    @bp.post("/<int:sid>/experiments/<int:eid>/regression")
    def save_regression(sid,eid):
        with database() as cur:
            owned(cur,sid)
            left = experiment(cur,sid,eid,request.form.get("slot",type=int))
            name,_,fields,records,_ = left["dataset"]
            numbers = left["failures"]
            if not numbers:
                abort(409,"没有未通过样本。")
            question,reference = left["scope"][:2]
            rows = [[records[n-1][question],left["rows"][n]["expected"]] for n in numbers]
            child = save_version(cur,sid,"回归 · "+name[:43],f"实验 #{eid} · 对象 {left['slot']+1}",
                                 [fields[question],fields[reference]],rows,left["did"],numbers,eid)
            audit(cur,sid,"生成回归集",f"{eid}/{child}")
        return redirect(f"/account/spaces/{sid}/datasets/{child}",303)
