"""Reproducible document-level retrieval benchmark. Start via run.sh."""
import argparse
import csv
import hashlib
import json
import math
import platform
import random
from contextlib import closing
from pathlib import Path
from statistics import mean
from time import perf_counter_ns
from unittest.mock import patch

import psycopg2
import retrieval
from gateway import vector

ROOT = Path(__file__).resolve().parent
MODES = ("lexical", "hybrid", "reranked")


def load(name):
    with (ROOT / name).open(encoding="utf-8", newline="") as stream:
        return list(csv.DictReader(stream, delimiter="\t"))


def dataset():
    documents = {}
    questions = []
    for row in load("corpus.tsv"):
        doc = int(row["id"])
        if doc in documents or not row["body"].strip():
            raise ValueError(row)
        documents[doc] = (row["title"], row["body"])
        for kind in ("direct", "paraphrase"):
            questions.append((kind, row[kind], [doc]))
    for row in load("multi.tsv"):
        expected = list(map(int, row["relevant"].split(",")))
        if len(set(expected)) != len(expected) or len(expected) < 2 or not set(expected) <= documents.keys():
            raise ValueError(row)
        questions.append(("multi", row["question"], expected))
    if len({q.strip() for _, q, _ in questions if q.strip()}) != len(questions):
        raise ValueError("Duplicate or empty query")
    return documents, questions


def strict_encode(text):
    result = encode(text)
    if result is None:
        raise RuntimeError("BGE unavailable, refusing silent fallback")
    return result


encode = retrieval.encode


def populate(cur, documents):
    cur.execute("CREATE EXTENSION vector")
    cur.execute("""CREATE TEMP TABLE portal_docs(id bigint PRIMARY KEY,title text,folder bigint);
                   CREATE TEMP TABLE portal_chunks(doc_id bigint,part int,body text,
                   embedding vector(2048),semantic vector(512),PRIMARY KEY(doc_id,part))""")
    for doc, (title, body) in documents.items():
        cur.execute("INSERT INTO portal_docs VALUES (%s,%s,NULL)", (doc,title))
        retrieval.index_shared(cur,doc,title,body,vector)
    cur.execute("SELECT doc_id,part,body FROM portal_chunks ORDER BY doc_id,part")
    rows = cur.fetchall()
    for doc, part, body in rows:
        embedding = strict_encode(documents[doc][0][:70]+"\n"+body)
        cur.execute("UPDATE portal_chunks SET semantic=%s::vector WHERE doc_id=%s AND part=%s",
                    (embedding,doc,part))
    cur.execute("ANALYZE portal_chunks")
    return len(rows)


def summary(rows):
    times = sorted(t for row in rows for t in row["ms"])
    return dict(queries=len(rows), searches=len(times),
                hit1=mean(int(bool(r["top5"]) and r["top5"][0] in r["expected"]) for r in rows),
                recall5=mean(r["recall5"] for r in rows),
                complete=sum(r["recall5"] == 1 for r in rows),
                p50_ms=times[math.ceil(len(times)*.5)-1], p95_ms=times[math.ceil(len(times)*.95)-1])


def measure(cur, questions, repeats):
    results = {m:[] for m in MODES}
    for run in range(repeats):
        order = list(range(len(questions)))
        random.Random(20261226+run).shuffle(order)
        for mode in MODES[run%3:]+MODES[:run%3]:
            # Keep the same ranking filters, only remove semantic encoding for lexical.
            encoder = (lambda text: None) if mode == "lexical" else strict_encode
            with patch.object(retrieval,"encode",encoder):
                def query(text):
                    return retrieval.search(cur,text,vector,space_id=None,limit=5,unique_docs=True,
                                            reorder=mode=="reranked")
                for i in order[:5]:
                    query(questions[i][1])
                for i in order:
                    kind,text,expected = questions[i]
                    start = perf_counter_ns()
                    hits = query(text)
                    elapsed = round((perf_counter_ns()-start)/1e6,4)
                    ids = [h.doc for h in hits]
                    if not run:
                        results[mode].append(dict(id=i,group=kind,query=text,expected=expected,top5=ids,
                                                  recall5=len(set(expected).intersection(ids))/len(expected),ms=[]))
                    row = results[mode][-1] if not run else results[mode][i]
                    if row["top5"] != ids:
                        raise RuntimeError(f"Unstable ranking for {mode} query {i}")
                    row["ms"].append(elapsed)
            results[mode].sort(key=lambda r:r["id"])
    return {m:dict(overall=summary(rows),groups={
        group:summary([r for r in rows if r["group"]==group])
        for group in ("direct","paraphrase","multi")},rows=rows) for m,rows in results.items()}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("scratch",type=Path)
    parser.add_argument("--repeats",type=int,default=3,choices=range(1,11))
    args = parser.parse_args()
    if not args.scratch.is_absolute() or not args.scratch.name.startswith("rag-bench."):
        parser.error("Use run.sh")
    docs, questions = dataset()
    files = [ROOT/name for name in ("corpus.tsv","multi.tsv","benchmark.py","run.sh")]
    files += [ROOT.parent/name for name in ("gateway.py","retrieval.py","encoder.py")]
    files += [Path("/opt/agent-encoder")/name for name in ("model_quantized.onnx","tokenizer.json")]
    hashes = {p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in files}
    with closing(psycopg2.connect(host=str(args.scratch),port=5432,dbname="postgres")) as conn:
        with conn.cursor() as cur:
            cur.execute("SHOW data_directory")
            if Path(cur.fetchone()[0]) != args.scratch/"db":
                raise RuntimeError("Unexpected database")
            count = populate(cur,docs)
            cur.execute("SELECT extversion FROM pg_extension WHERE extname='vector'")
            version = cur.fetchone()[0]
            results = measure(cur,questions,args.repeats)
        conn.rollback()
        print(json.dumps(dict(documents=len(docs),chunks=count,repeats=args.repeats,
                              postgres=conn.server_version,pgvector=version,python=platform.python_version(),
                              sha256=hashes,results=results),ensure_ascii=False,indent=2))


if __name__ == "__main__":
    main()
