"""Map immutable space resources to the administrator's local Node engineering APIs."""
import hashlib
import json
import re
from urllib import request as http
from urllib.error import HTTPError
from flask import abort, redirect, render_template, request
from psycopg2.extras import Json
from datasets import snapshot
from unified import admin_only, audit, navigation

BASE = "http://127.0.0.1:4317"
CLIENT = http.build_opener(http.ProxyHandler({}))


def native(path,body=None):
    data = json.dumps(body,ensure_ascii=False).encode() if body is not None else None
    req = http.Request(BASE+"/api/"+path,data=data,headers={"Origin":BASE,"Sec-Fetch-Site":"same-origin",
                                                         "Content-Type":"application/json"})
    try:
        with CLIENT.open(req,timeout=6) as response:
            return json.loads(response.read(64*1024*1024))
    except HTTPError as exc:
        abort(409,f"工程服务未接受请求（{exc.code}），请核对字段、容量或刷新版本。")
    except (OSError,ValueError):
        abort(409,"工程服务暂不可用，请检查服务状态后刷新。")


def link(cur,sid,kind,external,local,version,details):
    cur.execute("""INSERT INTO resource_links(space_id,kind,external_id,local_id,version,details)
                   VALUES(%s,%s,%s,%s,%s,%s)""",(sid,kind,external,local,version,Json(details)))
    audit(cur,sid,"关联"+kind,f"{local} v{version}")


def lock(cur,sid):
    cur.execute("SELECT id FROM spaces WHERE id=%s FOR UPDATE",(sid,))


def project_dataset(cur,sid,did,kind,x,y):
    name,v,fields,rows,_ = snapshot(cur,sid,did)
    if kind not in ("ml","studio","task") or x==y or any(i not in range(len(fields)) for i in (x,y)):
        abort(400,"请选择目标和两个不同的字段。")
    if any(row[i] is None or not str(row[i]).strip() for row in rows for i in (x,y)):
        abort(400,"输入和答案都不能为空。")
    lock(cur,sid)
    cur.execute("""SELECT external_id FROM resource_links WHERE space_id=%s AND kind=%s
                   AND local_id=%s AND details->>'input'=%s AND details->>'answer'=%s""",
                (sid,kind,did,str(x),str(y)))
    previous = cur.fetchone()
    if previous:
        return previous[0]
    title = f"S{sid}D{did}-{x}-{y} {name[:24]} v{v}"
    pairs = [(f"d{did}-r{i}",str(row[x]),str(row[y])) for i,row in enumerate(rows,1)]
    if kind=="ml":
        samples = [dict(sample_id=i,text=q,label=a,split="test") for i,q,a in pairs]
        result = native("ml/datasets",dict(name=title,format="json",content=json.dumps(samples,ensure_ascii=False)))
        key = result["manifest"]["id"]
    elif kind=="task":
        samples = [dict(sampleId=i,input=q,expectedOutput=a) for i,q,a in pairs]
        key = native("evaluations/task-sets",dict(schemaVersion=1,name=title,samples=samples))["taskSetId"]
    else:
        page = native("studio")
        payload = dict(name=title,fields=[dict(name="input",role="input"),dict(name="expected",role="answer")],
                       rows=[dict(input=q,expected=a) for _,q,a in pairs])
        existing = next((d for d in page["datasets"] if all(d[k]==value for k,value in payload.items())),None)
        if not existing:
            existing = native("studio",dict(kind="import",revision=page["revision"],dataset=payload))["datasets"][0]
        key = existing["id"]
    link(cur,sid,kind,key,did,v,dict(input=x,answer=y))
    return key


def agent_sources(page):
    for item in page["agents"]:
        draft = item["draft"]
        digest = hashlib.sha256(json.dumps(draft,sort_keys=True).encode()).hexdigest()
        yield item["id"]+"/draft/"+digest,draft,"草稿"
        for version in item["versions"]:
            yield item["id"]+"/"+str(version["version"]),version["config"],"v"+str(version["version"])


def import_resource(cur,sid,kind,key):
    lock(cur,sid)
    cur.execute("SELECT local_id FROM resource_links WHERE space_id=%s AND kind=%s AND external_id=%s",(sid,kind,key))
    previous = cur.fetchone()
    if previous:
        return previous[0]
    if kind=="agent":
        found = next(((a,label) for ident,a,label in agent_sources(native("studio")) if ident==key),None)
        if not found:
            abort(409,"工程草稿已更新，请刷新。")
        draft,label = found
        title = (draft["name"][:28]+" · "+label+" "+hashlib.sha256(key.encode()).hexdigest()[:6])
        cur.execute("SELECT count(*) FROM private_agents WHERE space_id=%s",(sid,))
        if cur.fetchone()[0]>=30 or len(draft["instructions"])>2000:
            abort(400,"请检查智能体数量与 2000 字指令限制。")
        cur.execute("INSERT INTO private_agents(space_id,name) VALUES (%s,%s) RETURNING id",(sid,title))
        aid = cur.fetchone()[0]
        cur.execute("""INSERT INTO private_agent_versions(space_id,agent_id,version,name,instruction,mode)
                       VALUES(%s,%s,1,%s,%s,'chat')""",(sid,aid,title,draft["instructions"]))
        link(cur,sid,kind,key,aid,1,dict(source=label,original=draft))
        return aid
    if kind=="ml" and re.fullmatch("[0-9a-f]{64}",key):
        item = native("ml/datasets/"+key)
        fields = ["sample_id","text","label","split"]
        rows = [[sample.get(k) for k in fields] for sample in item["samples"]]
        name = item["manifest"]["name"]
        info = dict(input=1,answer=2)
    elif kind=="studio":
        item = next((d for d in native("studio")["datasets"] if d["id"]==key),None)
        if not item:
            abort(404)
        fields = [f["name"] for f in item["fields"]]
        name,rows = item["name"],[[row[k] for k in fields] for row in item["rows"]]
        info = dict(fields=item["fields"],revision=item["version"])
    else:
        abort(400)
    title = (kind.upper()+" · "+name)[:48]
    if len(json.dumps(rows,ensure_ascii=False).encode())>4194304 or any(len(str(c))>4000 for row in rows for c in row):
        abort(400,"来源超过空间表格容量。")
    cur.execute("""SELECT count(*),coalesce(max(version) FILTER(WHERE name=%s),0)
                   FROM dataset_versions WHERE space_id=%s""",(title,sid))
    count,v = cur.fetchone()
    if count>=60:
        abort(409,"空间已达 60 个数据版本。")
    cur.execute("""INSERT INTO dataset_versions(space_id,name,version,source,fields,records)
                   VALUES(%s,%s,%s,%s,%s,%s) RETURNING id""",(sid,title,v+1,kind+"/"+key,Json(fields),Json(rows)))
    did = cur.fetchone()[0]
    link(cur,sid,kind,key,did,v+1,info)
    return did


def export_agent(cur,sid,aid,v):
    lock(cur,sid)
    cur.execute("SELECT name,instruction FROM private_agent_versions WHERE space_id=%s AND agent_id=%s AND version=%s",
                (sid,aid,v))
    config = cur.fetchone()
    if not config:
        abort(404)
    cur.execute("SELECT external_id FROM resource_links WHERE space_id=%s AND kind='draft' AND local_id=%s AND version=%s",
                (sid,aid,v))
    if cur.fetchone():
        return
    page = native("studio")
    draft = dict(name=f"S{sid}A{aid}v{v} {config[0][:24]}",instructions=config[1],model=None,tool="none",
                 inputFormat="text",outputFormat="text",maxOutputChars=2000,timeoutSeconds=60,datasetId="",mapping=[])
    agent = next((a for a in page["agents"] if a["draft"]==draft),None)
    if not agent:
        agent = native("studio",dict(kind="save",revision=page["revision"],agentId=None,draft=draft))["agents"][0]
    link(cur,sid,"draft",agent["id"],aid,v,{})


def register_bridge(bp,owned,database):
    @bp.post("/<int:sid>/exchange/opik")
    def opik_transfer(sid):
        admin_only()
        key = request.form["task"]
        action = request.form["action"]
        with database() as cur:
            ctx = navigation(cur,owned,sid)
            cur.execute("SELECT local_id FROM resource_links WHERE space_id=%s AND kind='task' AND external_id=%s",(sid,key))
            if not cur.fetchone():
                abort(404)
        if action=="preview":
            preview = native("evaluations/task-sets/preview",dict(taskSetId=key))
            if preview["taskSet"]["taskSetId"]!=key:
                abort(409,"预览与原版本不一致。")
            return render_template("publication.html",**ctx,preview=preview)
        if action=="publish" and request.form.get("confirm")=="yes":
            result = native("evaluations/task-sets/publish",dict(taskSetId=key,consentId=request.form["consent"]))
        elif action=="reconcile":
            result = native("evaluations/task-sets/reconcile",dict(taskSetId=key))
        else:
            abort(400,"请确认要发布的内容。")
        with database() as cur:
            owned(cur,sid)
            audit(cur,sid,"Opik "+result["kind"],key)
        return render_template("publication.html",**ctx,result=result)

    @bp.post("/<int:sid>/annotations")
    def annotation_import(sid):
        admin_only()
        key = request.form["external"]
        with database() as cur:
            owned(cur,sid)
            lock(cur,sid)
            cur.execute("SELECT local_id,details FROM resource_links WHERE space_id=%s AND kind='ml' AND external_id=%s",(sid,key))
            linked = cur.fetchone()
            if not linked:
                abort(404)
            did,mapping = linked
            name,_,fields,rows,source = snapshot(cur,sid,did)
            result = native("ml/annotations",dict(datasetId=key))
            labels = {r["sampleId"]:r["resolvedLabel"] for r in result["rows"] if r["status"]=="consistent"}
            ids = [row[0] for row in rows] if source=="ml/"+key else [f"d{did}-r{i}" for i in range(1,len(rows)+1)]
            if result["datasetId"]!=key or set(ids)!=set(labels) or len(labels)!=len(rows):
                abort(409,"请先在 Label Studio 处理缺失或冲突的标注，原版本未修改。")
            cur.execute("SELECT local_id FROM resource_links WHERE space_id=%s AND kind='annotation' AND external_id=%s",(sid,result["id"]))
            existing = cur.fetchone()
            if existing:
                return redirect(f"/account/spaces/{sid}/datasets/{existing[0]}",303)
            for sample,row in zip(ids,rows):
                row[mapping["answer"]] = labels[sample]
            cur.execute("SELECT count(*),max(version) FILTER(WHERE name=%s) FROM dataset_versions WHERE space_id=%s",(name,sid))
            total,latest = cur.fetchone()
            if total>=60:
                abort(409,"空间已达 60 个数据版本。")
            cur.execute("""INSERT INTO dataset_versions(space_id,name,version,source,fields,records)
                           VALUES(%s,%s,%s,%s,%s,%s) RETURNING id""",
                        (sid,name,latest+1,"Label Studio · D"+str(did),Json(fields),Json(rows)))
            new_id = cur.fetchone()[0]
            link(cur,sid,"annotation",result["id"],new_id,latest+1,dict(parent=did))
        return redirect(f"/account/spaces/{sid}/datasets/{new_id}",303)

    @bp.get("/<int:sid>/exchange")
    def exchange(sid):
        admin_only()
        with database() as cur:
            ctx = navigation(cur,owned,sid)
            cur.execute("SELECT id,name,version,fields FROM dataset_versions WHERE space_id=%s ORDER BY id DESC",(sid,))
            versions = cur.fetchall()
            cur.execute("SELECT kind,external_id,local_id,version FROM resource_links WHERE space_id=%s AND kind NOT LIKE 'copy-%%' ORDER BY created DESC",(sid,))
            links = cur.fetchall()
            cur.execute("SELECT agent_id,version,name FROM private_agent_versions WHERE space_id=%s ORDER BY agent_id,version DESC",(sid,))
            agents = cur.fetchall()
        studio = native("studio")
        sources = [("agent",key,d["name"]+" · "+label) for key,d,label in agent_sources(studio)]
        sources.extend(("studio",d["id"],d["name"]+" v"+str(d["version"])) for d in studio["datasets"])
        sources.extend(("ml",d["dataset"]["id"],d["dataset"]["name"]) for d in native("ml/datasets"))
        return render_template("exchange.html",**ctx,versions=versions,agents=agents,sources=sources,links=links,
                               batches=studio.get("reports",[]),
                               chosen=request.args.get("dataset",type=int))

    @bp.post("/<int:sid>/exchange")
    def exchange_save(sid):
        admin_only()
        form = request.form
        kind = form["kind"]
        with database() as cur:
            owned(cur,sid)
            if form["direction"]=="import":
                import_resource(cur,sid,kind,form["key"])
            elif kind=="draft":
                export_agent(cur,sid,form.get("agent",type=int),form.get("version",type=int))
            else:
                project_dataset(cur,sid,form.get("dataset",type=int),kind,form.get("input",type=int),form.get("answer",type=int))
        return redirect(f"/account/spaces/{sid}/exchange#links",303)
