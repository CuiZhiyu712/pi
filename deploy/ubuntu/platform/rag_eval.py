"""Space-owned, bounded retrieval experiments over versioned question/document pairs."""
import math
import re
from time import perf_counter

from flask import abort, g, redirect, render_template, request
from psycopg2.extras import Json

from datasets import snapshot
from libraries import choices
from retrieval import search


def available_libraries(cur, sid):
    return {f"{scope}{folder}": title for scope,folders in choices(cur,sid).items()
            for folder,title in folders.items()}


def inventory(cur, sid, libraries):
    docs = {}
    for scope in ("p", "s"):
        folders = [int(key[1:]) for key in libraries if key.startswith(scope)]
        if not folders:
            continue
        if scope == "p":
            cur.execute("""SELECT id,title,coalesce(folder,0) FROM space_docs
                           WHERE space_id=%s AND coalesce(folder,0)=ANY(%s) ORDER BY id""", (sid,folders))
        else:
            cur.execute("""SELECT id,title,coalesce(folder,0) FROM portal_docs
                           WHERE coalesce(folder,0)=ANY(%s) ORDER BY id""", (folders,))
        for doc,title,folder in cur.fetchall():
            docs[f"{scope}{doc}"] = (title, f"{scope}{folder}")
    return docs


def parameters(form, libraries, fields, size):
    selected = sorted(set(form.getlist("library")))
    if not selected:
        abort(400, "请至少选择一个知识库。")
    if not set(selected) <= libraries.keys():
        abort(403)
    question, reference, start, count, k = [form.get(key, type=int)
                                           for key in ("question","reference","start","count","k")]
    threshold = form.get("threshold",type=float)
    if question not in range(len(fields)) or reference not in range(len(fields)) or reference == question:
        abort(400, "请选择不同的问题列和目标文档编号列。")
    if count not in range(1,21) or start not in range(1,size-count+2):
        abort(400, "请选择数据集内连续的 1 至 20 行。")
    if k not in range(1,11) or threshold is None or not 0 <= threshold <= 1:
        abort(400, "Top K 需在 1 至 10 之间，阈值需在 0 至 1 之间。")
    return dict(libraries=selected, question=question, reference=reference, start=start, count=count,
                k=k, threshold=threshold, reorder=form.get("reorder") == "on")


def evaluate(cur, sid, vector, rows, settings):
    selected = settings["libraries"]
    docs = inventory(cur,sid,selected)
    targets = [(scope, [int(key[1:]) for key in selected if key.startswith(scope)])
               for scope in ("p","s")]
    samples = []
    start, k = settings["start"], settings["k"]
    deadline = perf_counter() + 12
    for number in range(start,start+settings["count"]):
        row = rows[number-1]
        raw = row[settings["question"]]
        query = str(raw).strip() if raw is not None else ""
        expected = sorted(set(re.split(r"[,，、;；\s]+",str(row[settings["reference"]]).strip())))
        if not query or len(query)>1000 or not set(expected) <= docs.keys():
            abort(400, f"第 {number} 行问题需为 1 至 1000 字，且所有目标文档须属于所选知识库。")
        ranked = []
        began = perf_counter()
        for scope,folders in targets:
            if not folders:
                continue
            if perf_counter() >= deadline:
                abort(409, "检索耗时较长，请缩小评测行数或知识库范围后重试。")
            hits = search(cur,query,vector,space_id=sid if scope=="p" else None,actor=g.user,
                          limit=k,unique_docs=True,selected=folders,threshold=settings["threshold"],
                          reorder=settings["reorder"])
            ranked.extend((hit.score, f"{scope}{hit.doc}", hit.semantic) for hit in hits)
        ranked.sort(key=lambda hit: -hit[0])
        results = [doc for _,doc,_ in ranked[:k]]
        elapsed = round((perf_counter()-began)*1000,3)
        recall = len(set(expected).intersection(results))/len(expected)
        samples.append(dict(number=number,expected=expected,hits=results,ms=elapsed,recall=recall,
                            lexical=sum(not semantic for _,_,semantic in ranked[:k])))
    times = sorted(row["ms"] for row in samples)
    n = len(samples)
    summary = dict(recall=sum(row["recall"] for row in samples)/n,
                   hit1=sum(bool(row["hits"]) and row["hits"][0] in row["expected"] for row in samples)/n,
                   complete=sum(row["recall"]==1 for row in samples),
                   lexical=sum(row["lexical"] for row in samples),
                   p50=times[math.ceil(n*.5)-1],p95=times[math.ceil(n*.95)-1])
    return summary,samples


def register_rag_eval(bp, owned, database, vector):
    @bp.post("/<int:sid>/evaluations/rag")
    def run_rag_eval(sid):
        did = request.form.get("dataset",type=int)
        with database() as cur:
            # Keep the corpus and grants consistent across every query of this batch.
            cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            owned(cur,sid)
            cur.execute("SELECT pg_try_advisory_xact_lock(%s)", (-sid,))
            if not cur.fetchone()[0]:
                abort(409, "该空间已有检索评测正在运行。")
            _,_,fields,rows,_ = snapshot(cur,sid,did)
            settings = parameters(request.form,available_libraries(cur,sid),fields,len(rows))
            summary,samples = evaluate(cur,sid,vector,rows,settings)
            cur.execute("""INSERT INTO rag_evaluations(space_id,dataset_id,settings,summary,samples)
                           VALUES (%s,%s,%s,%s,%s) RETURNING id""",
                        (sid,did,Json(settings),Json(summary),Json(samples)))
            eid = cur.fetchone()[0]
        return redirect(f"/account/spaces/{sid}/evaluations/rag?dataset={did}&report={eid}",303)

    @bp.get("/<int:sid>/evaluations/rag")
    def rag_eval(sid):
        with database() as cur:
            space = owned(cur,sid)
            cur.execute("SELECT id,name FROM spaces WHERE owner=%s ORDER BY id DESC", (g.user,))
            spaces = cur.fetchall()
            libraries = available_libraries(cur,sid)
            docs = inventory(cur,sid,libraries)
            cur.execute("""SELECT id,name,version,jsonb_array_length(records) FROM dataset_versions
                           WHERE space_id=%s ORDER BY id DESC""", (sid,))
            versions = cur.fetchall()
            did = request.args.get("dataset",type=int,default=versions[0][0] if versions else None)
            fields, rows, history, samples = [], [], [], []
            if did is not None:
                _,_,fields,rows,_ = snapshot(cur,sid,did)
                cur.execute("""SELECT id,settings,summary,created AT TIME ZONE 'Asia/Shanghai'
                               FROM rag_evaluations WHERE space_id=%s AND dataset_id=%s ORDER BY id DESC""",
                            (sid,did))
                history = [item for item in cur.fetchall() if set(item[1]["libraries"]) <= libraries.keys()]
            eid = request.args.get("report",type=int,default=history[0][0] if history else None)
            current = next((item for item in history if item[0]==eid),None)
            if eid is not None:
                if not current:
                    abort(404)
                cur.execute("SELECT samples FROM rag_evaluations WHERE id=%s AND space_id=%s", (eid,sid))
                samples = cur.fetchone()[0]
        return render_template("rag_eval.html",space=space,spaces=spaces,libraries=libraries,docs=docs,
                               versions=versions,did=did,fields=fields,rows=rows,history=history,
                               current=current,samples=samples)
