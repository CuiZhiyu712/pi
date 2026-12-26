"""Check passage coverage and query expansion against a private test cluster."""
import json
import sys
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import psycopg2
import retrieval
from benchmark import dataset, populate, strict_encode, vector


def fixed(text, size=400, overlap=60):
    return [(i, text[i:i+size]) for i in range(0, len(text), size-overlap) if text[i:i+size].strip()]


def check_splits(text):
    assert retrieval.chunks("  ") == []
    assert retrieval.chunks("甲"*400) == [(0, "甲"*400)]
    assert [i for i, _ in retrieval.chunks("A"*450, 200, 50)] == [0, 150, 300]
    for size in (200, 400, 1200):
        for overlap in (0, 60, size//2):
            end = 0
            for start, body in retrieval.chunks(text, size, overlap):
                assert start == (end-overlap if end else 0)
                assert 0 < len(body) <= size and text.startswith(body, start)
                end = start + len(body)
            assert end == len(text)
    for query in ("快递地址填错", "取消会议室预约", "医保凭证报销", "收件箱里的邮件如何撤回", "NX-301"):
        assert retrieval.expand_query(query) == query


def compare(cur, docs):
    cases = [
        (20, "口令输错太多次怎样解锁"),
        (21, "发件箱空间不足能扩容吗"),
        (36, "快递发走了还能撤单吗"),
        (37, "包裹的运输轨迹在哪看"),
        (24, "办公设备坏了找哪个部门"),
        (43, "ＥＸ－７２１"),
        (38, "快递地址填错怎么修改"),
        (22, "收件箱里的邮件如何撤回"),
        (19, "登录密码忘记怎么重置"),
    ]
    populate(cur, docs)
    rows = []
    for doc, query in cases:
        def ranking():
            return [hit.doc for hit in retrieval.search(cur, query, vector, space_id=None,
                                                       limit=5, unique_docs=True)]
        with patch.object(retrieval, "expand_query", lambda text: text):
            baseline = ranking()
        current = ranking()
        rows.append(dict(question=query, expected=doc, normalized_only=baseline, expanded=current))
        if doc == 43:
            assert current[0] == doc
    return rows


def passages(cur, docs, questions):
    text = "\n".join(body for title, body in docs.values())
    check_splits(text)
    results = []
    for overlap in (0, 60):
        for split in (fixed, retrieval.chunks):
            parts = split(text, 400, overlap)
            intact = sum(any(body in chunk for _, chunk in parts) for _, body in docs.values())
            cur.execute("TRUNCATE portal_chunks, portal_docs")
            cur.execute("INSERT INTO portal_docs VALUES (1,'综合手册',NULL)")
            for start, body in parts:
                embedding = strict_encode("综合手册\n" + body)
                cur.execute("INSERT INTO portal_chunks VALUES (1,%s,%s,%s::vector,%s::vector)",
                            (start, body, vector("综合手册 " + body), embedding))
            hits = 0
            for kind, query, expected in questions:
                if kind != "direct":
                    continue
                answer = docs[expected[0]][1]
                found = retrieval.search(cur, query, vector, space_id=None, limit=1)
                hits += int(bool(found) and answer in found[0].body)
            results.append(dict(strategy=split.__name__, overlap=overlap, chunks=len(parts),
                                intact=intact, top1_full_answer=hits, questions=len(docs)))
    return results


if __name__ == "__main__":
    scratch = Path(sys.argv[1])
    if not scratch.is_absolute() or not scratch.name.startswith("rag-bench."):
        raise ValueError("Use run.sh --passages")
    docs, questions = dataset()
    with closing(psycopg2.connect(host=str(scratch), port=5432, dbname="postgres")) as conn:
        with conn.cursor() as cur, patch.object(retrieval, "encode", strict_encode):
            cur.execute("SHOW data_directory")
            if Path(cur.fetchone()[0]) != scratch/"db":
                raise RuntimeError("Unexpected database")
            report = dict(queries=compare(cur, docs), passages=passages(cur, docs, questions))
        conn.rollback()
    print(json.dumps(report, ensure_ascii=False, indent=2))
