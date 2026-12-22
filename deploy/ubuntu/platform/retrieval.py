"""Scoped Chinese retrieval with asynchronous indexing and a lexical fallback."""
import json
import math
import re
import socket
from typing import NamedTuple

from psycopg2.extras import execute_values


class Match(NamedTuple):
    doc: int
    title: str
    part: int
    body: str
    score: float
    semantic: bool


def encode(text):
    try:
        with socket.socket(socket.AF_UNIX) as conn:
            conn.settimeout(2)
            conn.connect("/run/agent-encoder/embed.sock")
            conn.sendall(json.dumps(text, ensure_ascii=False).encode() + b"\n")
            with conn.makefile("rb") as stream:
                values = json.loads(stream.readline(24000))
            if len(values) == 512 and all(math.isfinite(v) for v in values):
                return values
    except (OSError, ValueError, TypeError):
        pass
    return None


def chunks(text):
    return [(i, text[i:i+400]) for i in range(0, len(text), 340) if text[i:i+400].strip()]


def index_shared(cur, doc, title, text, vector):
    execute_values(cur, """INSERT INTO portal_chunks(doc_id,part,body,embedding)
                           VALUES %s ON CONFLICT DO NOTHING""",
                   [(doc, i, body, vector(title + " " + body)) for i, body in chunks(text)],
                   template="(%s,%s,%s,%s::vector)", page_size=10)


def index_pending(database, vector):
    with database() as cur:
        cur.execute("""SELECT id,title,body FROM portal_docs d WHERE NOT EXISTS
                       (SELECT 1 FROM portal_chunks WHERE doc_id=d.id) ORDER BY id LIMIT 1""")
        old = cur.fetchone()
        if old:
            index_shared(cur, *old, vector)
        cur.execute("""(SELECT 'shared',c.doc_id,c.part,d.title,c.body FROM portal_chunks c
                       JOIN portal_docs d ON d.id=c.doc_id WHERE semantic IS NULL ORDER BY c.doc_id,c.part LIMIT 4)
                       UNION ALL
                       (SELECT 'private',c.doc_id,c.part,d.title,c.body FROM space_chunks c
                       JOIN space_docs d ON d.id=c.doc_id WHERE semantic IS NULL ORDER BY c.doc_id,c.part LIMIT 4)""")
        batch = cur.fetchall()
    for scope, doc, part, title, body in batch:
        embedding = encode(title[:70] + "\n" + body)
        if embedding is None:
            return False
        with database() as cur:
            sql = ("UPDATE portal_chunks SET semantic=%s::vector WHERE doc_id=%s AND part=%s"
                   if scope == "shared" else
                   "UPDATE space_chunks SET semantic=%s::vector WHERE doc_id=%s AND part=%s")
            cur.execute(sql, (embedding, doc, part))
    return bool(batch)


def rerank(query, hits, limit):
    """Rescore only the strongest candidates using query-term coverage and title evidence."""
    terms = set(re.findall(r"(?=([\u4e00-\u9fff]{2}))",query))
    terms.update(re.findall(r"[a-z0-9][a-z0-9_.-]{1,}",query.casefold()))
    if not terms:
        return hits
    size = max(24,limit*4)
    ranked = []
    for hit in hits[:size]:
        title = hit.title.casefold()
        text = title + " " + hit.body.casefold()
        bonus = sum(1.5 if term in title else 1 if term in text else 0 for term in terms)
        ranked.append(hit._replace(score=hit.score+0.12*bonus/len(terms)))
    ranked.sort(key=lambda hit: (-hit.score,hit.doc,hit.part))
    return ranked+hits[size:]


def search(cur, query, vector, *, space_id, limit=3, unique_docs=False):
    """None selects published documents only. Private callers must pass a verified space."""
    semantic = encode("为这个句子生成表示以用于检索相关文章：" + query)
    args = [vector(query), semantic]
    source = "portal_chunks c JOIN portal_docs d ON d.id=c.doc_id"
    if space_id is not None:
        source = "space_chunks c JOIN space_docs d ON d.id=c.doc_id WHERE d.space_id=%s"
        args.append(space_id)
    cur.execute("""SELECT d.id,d.title,c.part,c.body,
                          1-(c.embedding <=> %s::vector),1-(c.semantic <=> %s::vector)
                   FROM """ + source, args)
    tokens = re.findall(r"[a-z0-9][a-z0-9_.-]{2,}", query.casefold())
    hits = []
    for doc, title, part, body, lexical, meaning in cur:
        text = (title + " " + body).casefold()
        exact = query.casefold() in text or any(token in text for token in tokens)
        if not exact and lexical < 0.05 and (meaning is None or meaning < 0.43):
            continue
        score = lexical if meaning is None else 0.76 * meaning + 0.24 * lexical
        hits.append(Match(doc, title, part, body, score + (0.45 if exact else 0), meaning is not None))
    hits.sort(key=lambda hit: (-hit.score, hit.doc, hit.part))
    results = []
    for hit in rerank(query,hits,limit):
        if any(prev.doc == hit.doc and (unique_docs or abs(prev.part - hit.part) < 200) for prev in results):
            continue
        results.append(hit)
        if len(results) == limit:
            break
    return results


def evidence(cur, question, vector, *, space_id):
    return [(f"{hit.title} · 第 {hit.part + 1} 字起", hit.body)
            for hit in search(cur, question, vector, space_id=space_id)]
