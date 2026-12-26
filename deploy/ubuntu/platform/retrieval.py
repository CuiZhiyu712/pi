"""Scoped Chinese retrieval with asynchronous indexing and a lexical fallback."""
import json
import math
import re
import socket
from typing import NamedTuple

from psycopg2.extras import execute_values
from libraries import folders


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


def chunks(text,size=400,overlap=60):
    """Preserve source offsets and prefer a sentence end near the size limit."""
    if size <= 0 or not 0 <= overlap < size:
        raise ValueError("Expected 0 <= overlap < size")
    parts = []
    start = 0
    while start < len(text):
        end = min(start + size, len(text))
        if end < len(text):
            # Limit backtracking to a quarter of the stride, even at high overlap.
            floor = end - (size - overlap) // 4 - 1
            boundary = max(text.rfind(mark, floor, end) for mark in "。！？；\n!?")
            if boundary >= floor:
                end = boundary + 1
        body = text[start:end]
        if body.strip():
            parts.append((start, body))
        if end == len(text):
            break
        start = end - overlap
    return parts


_WIDTH = str.maketrans({code: code - 0xfee0 for code in range(0xff01, 0xff5f)})
_EXPANSIONS = (
    (r"收件箱|发件箱|电子信箱|邮箱", r"满|配额|不足|上限|扩容", "邮箱容量"),
    (r"密码|口令|登录|凭证", r"输错|失败|错误次数|解锁", "登录失败 账号锁定"),
    (r"包裹|快递|订单|发货", r"不想要|拦截|撤单|取消", "取消订单"),
    (r"快递|包裹|运单", r"到哪|进度|轨迹|追踪", "物流跟踪"),
    (r"电脑|笔记本|办公设备", r"坏了|报修|修理", "设备维修"),
)


def expand_query(query):
    """Add local search terms only when both a topic and an intent match."""
    terms = [term for topic, intent, term in _EXPANSIONS
             if term not in query and re.search(topic, query) and re.search(intent, query)]
    return " ".join([query, *terms])


def index_shared(cur, doc, title, text, vector, size=400, overlap=60):
    execute_values(cur, """INSERT INTO portal_chunks(doc_id,part,body,embedding)
                           VALUES %s ON CONFLICT DO NOTHING""",
                   [(doc, i, body, vector(title + " " + body)) for i, body in chunks(text,size,overlap)],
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


def search(cur, query, vector, *, space_id, limit=3, unique_docs=False, actor=None, selected=None, threshold=0, reorder=True):
    """Restrict candidates before scoring. Anonymous shared searches see only public material."""
    query = query.translate(_WIDTH).strip()
    if not query:
        return []
    expanded = expand_query(query)
    semantic = encode("为这个句子生成表示以用于检索相关文章：" + expanded)
    args = [vector(expanded), semantic]
    source = "portal_chunks c JOIN portal_docs d ON d.id=c.doc_id WHERE true"
    if space_id is not None:
        source = "space_chunks c JOIN space_docs d ON d.id=c.doc_id WHERE d.space_id=%s"
        args.append(space_id)
    else:
        allowed=folders(cur,None,actor) if actor else {0:""}
        selected=list(allowed) if selected is None else [i for i in selected if i in allowed]
    if selected is not None:
        if not selected:
            return []
        source+=" AND coalesce(d.folder,0)=ANY(%s::bigint[])"
        args.append(selected)
    cur.execute("""SELECT d.id,d.title,c.part,c.body,
                          1-(c.embedding <=> %s::vector),1-(c.semantic <=> %s::vector)
                   FROM """ + source, args)
    tokens = re.findall(r"[a-z0-9][a-z0-9_.-]{2,}", query.casefold())
    hits = []
    for doc, title, part, body, lexical, meaning in cur:
        text = (title + " " + body).translate(_WIDTH).casefold()
        exact = query.casefold() in text or any(token in text for token in tokens)
        if not exact and lexical < 0.05 and (meaning is None or meaning < 0.43):
            continue
        score = lexical if meaning is None else 0.76 * meaning + 0.24 * lexical
        if score<threshold:
            continue
        hits.append(Match(doc, title, part, body, score + (0.45 if exact else 0), meaning is not None))
    hits.sort(key=lambda hit: (-hit.score, hit.doc, hit.part))
    results = []
    for hit in (rerank(expanded,hits,limit) if reorder else hits):
        if any(prev.doc == hit.doc and (unique_docs or abs(prev.part - hit.part) < 200) for prev in results):
            continue
        results.append(hit)
        if len(results) == limit:
            break
    return results


def evidence(cur, question, vector, *, space_id, mode, actor, options=None):
    options=options or {}
    limit=options.get("top_k",3)
    bound=options.get("libraries",[])
    ranked=[]
    for scope,sid,label in (("p",space_id,"私人"),("s",None,"共享")):
        selected=[int(key[1:]) for key in bound if key.startswith(scope)]
        if not selected and (bound or scope!=mode[0]):
            continue
        hits=search(cur,question,vector,space_id=sid,actor=actor,selected=selected or None,limit=limit,
                    threshold=options.get("threshold",0),reorder=options.get("rerank",True))
        ranked.extend((hit.score,f"{label} · {hit.title} · 第 {hit.part+1} 字起",hit.body) for hit in hits)
    ranked.sort(key=lambda item:-item[0])
    return [(title,body) for _,title,body in ranked[:limit]]
