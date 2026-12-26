"""Recompute all benchmark metrics offline from the fixtures and recorded rankings."""
import csv
import hashlib
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def check_metrics(rows, stats):
    times = sorted(t for row in rows for t in row["ms"])
    count = len(rows)
    recalls = [row["recall5"] for row in rows]
    first = sum(bool(row["top5"]) and row["top5"][0] in row["expected"] for row in rows)
    computed = dict(queries=count, searches=len(times), complete=recalls.count(1),
                    hit1=first/count, recall5=sum(recalls)/count,
                    p50_ms=times[(len(times)-1)//2], p95_ms=times[(95*len(times)-1)//100])
    if computed != stats:
        raise ValueError((computed, stats))


def verify(report):
    questions = []
    docs = set()
    for name in ("corpus.tsv", "multi.tsv"):
        path = ROOT / name
        if hashlib.sha256(path.read_bytes()).hexdigest() != report["sha256"][name]:
            raise ValueError(f"Fixture changed: {name}")
        with path.open(encoding="utf-8", newline="") as stream:
            for row in csv.DictReader(stream, delimiter="\t"):
                if name == "corpus.tsv":
                    doc = int(row["id"])
                    docs.add(doc)
                    questions.extend((group, row[group], [doc]) for group in ("direct", "paraphrase"))
                else:
                    questions.append(("multi", row["question"], list(map(int, row["relevant"].split(",")))))
    if report["documents"] != len(docs) or report["repeats"] < 1:
        raise ValueError("Invalid report metadata")
    for mode in ("lexical", "hybrid", "reranked"):
        result = report["results"][mode]
        rows = result["rows"]
        for i, (question, row) in enumerate(zip(questions, rows, strict=True)):
            if i != row["id"] or question != (row["group"], row["query"], row["expected"]):
                raise ValueError((mode, i, "question"))
            hits = row["top5"]
            if len(hits) > 5 or len(set(hits)) != len(hits) or not set(hits) <= docs:
                raise ValueError((mode, i, "ranking"))
            gold = row["expected"]
            if sum(doc in hits for doc in gold)/len(gold) != row["recall5"]:
                raise ValueError((mode, i, "recall"))
            if len(row["ms"]) != report["repeats"] or not all(math.isfinite(t) and t >= 0 for t in row["ms"]):
                raise ValueError((mode, i, "latency"))
        check_metrics(rows, result["overall"])
        for group in ("direct", "paraphrase", "multi"):
            check_metrics([row for row in rows if row["group"] == group], result["groups"][group])
        print(mode, "OK", result["overall"])


if __name__ == "__main__":
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "results.json"
    verify(json.loads(source.read_text(encoding="utf-8")))
