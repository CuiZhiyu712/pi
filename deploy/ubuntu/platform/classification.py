"""Local classification reports use the same dataset versions, history and export as agent runs."""
import json
from flask import abort, jsonify, redirect, render_template, request
import re
from bridge import native, link, lock
from unified import admin_only
from psycopg2.extras import Json
from datasets import snapshot
from evaluations import report
from unified import audit,navigation


def metrics(rows):
    if not rows or any(not label.strip() or len(label)>100 or "\x00" in label for _,truth,pred in rows for label in (truth,pred)):
        abort(400,"请提供 1 至 100 字的非空分类标签。")
    labels = sorted({label for _,truth,pred in rows for label in (truth,pred)})
    if len(labels)>100:
        abort(400,"类别超过 100 种。")
    matrix = [[0]*len(labels) for _ in labels]
    index = {label:i for i,label in enumerate(labels)}
    for _,truth,pred in rows:
        matrix[index[truth]][index[pred]] += 1
    stats = []
    for i,label in enumerate(labels):
        hit = matrix[i][i]
        total = sum(matrix[i])
        predicted = sum(row[i] for row in matrix)
        stats.append(dict(label=label,total=total,precision=hit/(predicted or 1),recall=hit/(total or 1),
                          f1=2*hit/((total+predicted) or 1)))
    return dict(count=len(rows),accuracy=sum(a==b for _,a,b in rows)/len(rows),
                macro=sum(s["f1"] for s in stats)/len(labels),stats=stats,matrix=matrix,rows=rows)


def save_report(cur,sid,did,question,reference,start,rows,title,source=None):
    values = metrics(rows)
    values.update(title=title,source=source)
    cur.execute("""INSERT INTO evaluations(space_id,dataset_id,input_col,expected_col,start_row,sample_count,ml_result)
                   VALUES(%s,%s,%s,%s,%s,%s,%s) RETURNING id""",(sid,did,question,reference,start,len(rows),Json(values)))
    eid = cur.fetchone()[0]
    audit(cur,sid,"生成分类报告",eid)
    return eid


def classify_agent(cur,sid,source,slot):
    result = report(cur,sid,source)
    if result["grading"]!="exact" or result["pending"] or slot not in range(len(result["scores"])):
        abort(400,"请选择已完成的精确匹配实验。")
    score = result["scores"][slot]
    if score["errors"]:
        abort(400,"存在执行失败的样本，请处理后再计算分类指标。")
    did = result["did"]
    fields = snapshot(cur,sid,did)[2]
    rows = [(f"d{did}-r{n}",case["expected"],case["results"][slot]["answer"].strip())
            for n,case in result["cases"].items()]
    return save_report(cur,sid,did,fields.index(result["input"]),fields.index(result["expected"]),result["start"],
                       rows,f'{score["title"]} v{score["version"]}',source)


def register_classification(bp,owned,database):
    @bp.post("/<int:sid>/classification/studio")
    def studio_result(sid):
        admin_only()
        key = request.form["batch"]
        with database() as cur:
            owned(cur,sid)
            lock(cur,sid)
            cur.execute("SELECT local_id FROM resource_links WHERE space_id=%s AND kind='studio-run' AND external_id=%s",(sid,key))
            existing = cur.fetchone()
            if existing:
                return redirect(f"/account/spaces/{sid}/evaluations/{existing[0]}",303)
            page = native("studio")
            run = next((b for b in page.get("reports",[]) if b["id"]==key),None)
            if not run or run["rule"]["kind"]!="classification" or any(i["score"]["kind"]=="invalid" for i in run["items"]):
                abort(409,"请选择所有样本均已评分的分类报告。")
            agent = next(a for a in page["agents"] if a["id"]==run["agentId"])
            config = agent["versions"][run["version"]-1]["config"]
            cur.execute("SELECT local_id,details FROM resource_links WHERE space_id=%s AND kind='studio' AND external_id=%s",
                        (sid,config["datasetId"]))
            binding = cur.fetchone()
            if not binding:
                abort(409,"请先关联该报告的 Studio 数据集。")
            did,info = binding
            fields = snapshot(cur,sid,did)[2]
            x = info["input"] if "input" in info else fields.index(config["mapping"][0]["field"])
            y = info["answer"] if "answer" in info else fields.index(run["rule"]["answer"])
            rows = [(f'd{did}-r{item["row"]+1}',item["score"]["expected"],item["score"]["actual"]) for item in run["items"]]
            eid = save_report(cur,sid,did,x,y,1,rows,f'Studio · {config["name"]} v{run["version"]}')
            link(cur,sid,"studio-run",key,eid,1,dict(agent=agent["id"],version=run["version"]))
        return redirect(f"/account/spaces/{sid}/evaluations/{eid}",303)

    @bp.get("/<int:sid>/classification/<int:did>/template")
    def prediction_template(sid,did):
        with database() as cur:
            owned(cur,sid)
            rows = snapshot(cur,sid,did)[3]
        response = jsonify([dict(sample_id=f"d{did}-r{i}",predicted_label="") for i in range(1,len(rows)+1)])
        response.headers["Content-Disposition"] = f'attachment; filename="predictions-{did}.json"'
        return response

    @bp.post("/<int:sid>/classification/engineering")
    def engineering_result(sid):
        admin_only()
        key = request.form["run"].strip()
        if not re.fullmatch("[a-f0-9-]{36}",key):
            abort(400,"请使用工程 ML 运行编号。")
        with database() as cur:
            owned(cur,sid)
            lock(cur,sid)
            cur.execute("SELECT local_id FROM resource_links WHERE kind='ml-run' AND space_id=%s AND external_id=%s",(sid,key))
            old = cur.fetchone()
            if old:
                eid = old[0]
            else:
                item = native("ml/evaluations/runs/"+key)["result"]
                cur.execute("SELECT local_id,details FROM resource_links WHERE space_id=%s AND kind='ml' AND external_id=%s",
                            (sid,item["datasetId"]))
                binding = cur.fetchone()
                if not binding:
                    abort(409,"请先关联该实验的 ML 数据集。")
                did,info = binding
                rows = [(r["sample_id"],r["gold_label"],r["predicted_label"]) for r in item["rows"]]
                eid = save_report(cur,sid,did,info["input"],info["answer"],1,rows,"工程 ML · "+key)
                link(cur,sid,"ml-run",key,eid,1,dict(annotation=item["annotationVersionId"]))
        return redirect(f"/account/spaces/{sid}/evaluations/{eid}",303)

    @bp.route("/<int:sid>/classification",methods=["GET","POST"])
    def classification(sid):
        with database() as cur:
            ctx = navigation(cur,owned,sid)
            if request.method=="GET":
                cur.execute("SELECT id,name,version,fields,jsonb_array_length(records) FROM dataset_versions WHERE space_id=%s ORDER BY id DESC",(sid,))
                return render_template("classification.html",**ctx,versions=cur.fetchall(),chosen=request.args.get("dataset",type=int))
            form = request.form
            if "evaluation" in form:
                eid = classify_agent(cur,sid,form.get("evaluation",type=int),form.get("slot",type=int))
            else:
                did = form.get("dataset",type=int)
                name,v,fields,records,_ = snapshot(cur,sid,did)
                x,y = form.get("input",type=int),form.get("answer",type=int)
                if x==y or any(i not in range(len(fields)) for i in (x,y)):
                    abort(400,"输入与标签列必须不同。")
                try:
                    raw = json.loads(request.files["file"].read().decode("utf-8-sig"))
                    if not isinstance(raw,list) or len(raw)!=len(records):
                        raise ValueError()
                    predictions = {}
                    for row in raw:
                        label = row["predicted_label"]
                        if not isinstance(label,str):
                            raise ValueError()
                        label.encode()
                        predictions[row["sample_id"]] = label.strip()
                    rows = []
                    for n,record in enumerate(records,1):
                        key = f"d{did}-r{n}"
                        if record[y] is None:
                            raise ValueError()
                        rows.append((key,str(record[y]).strip(),predictions[key]))
                except (KeyError,ValueError,TypeError,RecursionError):
                    abort(400,"请按模板提交完整的预测数组，样本编号必须唯一且对应此版本。")
                eid = save_report(cur,sid,did,x,y,1,rows,f"{name} v{v} · 上传预测")
        return redirect(f"/account/spaces/{sid}/evaluations/{eid}",303)
