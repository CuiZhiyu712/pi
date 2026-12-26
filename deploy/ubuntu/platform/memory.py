"""Scoped, opt-in preference capture and retrieval for interactive turns."""
import re
import unicodedata

from flask import abort, g, redirect, render_template, request
from retrieval import encode

_SECRET = re.compile(r"密码|验证码|密钥|口令|身份证|银行卡|token|password|api[_ -]?key|secret|sk-|https?://|\d{11}", re.I)
_FACTS = (
    ("称呼", r"(?:请叫我|以后叫我|我的名字是|我叫)(.{1,24})"),
    ("回答语言", r"(?:请|以后|默认|请默认)?用(中文|英文|英语|日语|法语|德语)(?:回答|回复|交流)"),
    ("编程语言", r"(?:我(?:常用|主要使用|偏好)的编程语言是|代码示例用)(.{1,32})"),
    ("职业", r"我的职业是(.{1,48})"),
    ("偏好", r"我(?:更)?(?:喜欢|偏好)(.{1,80})"),
)


def extract_fact(question):
    """Only recognize a single declarative user preference or explicit key/value."""
    text = unicodedata.normalize("NFKC", question).strip().rstrip("。.")
    if _SECRET.search(text) or re.search(r"[?？;。!\n\r]|吗$|呢$|不要记|别记|忘记", text):
        return None
    text = re.sub(r"^(?:请)?记住[:, ]*", "", text)
    for topic, pattern in _FACTS:
        match = re.fullmatch(pattern, text)
        if match:
            value = match[1].strip()
            return (topic, value) if value else None
    explicit = re.fullmatch(r"(?:请)?记住[：: ]*([\w-]{1,40})[：:=](.{1,160})", question.strip())
    if explicit and explicit[2].strip():
        return explicit[1].casefold(), explicit[2].strip()
    return None


def save(cur, owner, sid, aid, topic, value, importance, *, manual):
    """Manual edits pin a key against subsequent automatic changes."""
    topic = unicodedata.normalize("NFKC", topic).strip().casefold()
    value = value.strip()
    if not (1 <= len(topic) <= 40 and 1 <= len(value) <= 400 and importance in range(1, 6)):
        if manual:
            abort(400, "主题最多 40 字，内容最多 400 字，重要性为 1 至 5。")
        return False
    if "\0" in topic+value or _SECRET.search(topic+" "+value):
        if manual:
            abort(400, "请勿在记忆中保存凭证、链接或敏感号码。")
        return False
    semantic = encode(topic+" "+value)
    cur.execute("""INSERT INTO memory_items(owner,space_id,agent_id,topic,content,importance,manual,semantic)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s::vector)
                   ON CONFLICT (owner,space_id,agent_id,topic) DO UPDATE SET
                     content=excluded.content, importance=excluded.importance, manual=excluded.manual,
                     semantic=excluded.semantic, updated=now()
                   WHERE excluded.manual OR (NOT memory_items.manual AND memory_items.content<>excluded.content)""",
                (owner, sid, aid, topic, value, importance, manual, semantic))
    return bool(cur.rowcount)


def recall(cur, owner, sid, aid, query):
    """Prefer the narrowest scope per topic before ranking. Never retrieve another agent."""
    cur.execute("""SELECT DISTINCT ON (topic) id,topic,content,importance,
                   greatest(0,extract(epoch FROM now()-updated)/86400)::float8 AS age
                   FROM memory_items WHERE owner=%s AND (space_id IS NULL OR space_id=%s)
                   AND (agent_id IS NULL OR agent_id=%s)
                   ORDER BY topic,agent_id NULLS LAST,space_id NULLS LAST""", (owner,sid,aid))
    rows = cur.fetchall()
    if not rows:
        return []
    embedding = encode("为这个句子生成表示以用于检索相关文章："+query)
    similarities = {}
    if embedding is not None:
        cur.execute("""SELECT id,1-(semantic <=> %s::vector) FROM memory_items
                       WHERE owner=%s AND id=ANY(%s) AND semantic IS NOT NULL""",
                    (embedding, owner, [row[0] for row in rows]))
        similarities = dict(cur.fetchall())
    ranked = []
    for mid, topic, value, importance, age in rows:
        lexical = float(topic in query.casefold() or value.casefold() in query.casefold())
        relevance = max(lexical, similarities.get(mid, 0))
        if relevance < .45 and importance < 4 and topic not in ("称呼","回答语言","偏好"):
            continue
        score = .65*relevance + .25*importance/5 + .10*2**(-age/30)
        ranked.append((score, mid, f"{topic}：{value}"))
    return [item[2] for item in sorted(ranked, reverse=True)[:6]]


def capture(cur, sid, owner, aid, question):
    fact = extract_fact(question)
    if not fact:
        return False
    cur.execute("""SELECT 1 FROM spaces WHERE id=%s AND owner=%s
                   AND memory_enabled AND memory_capture FOR SHARE""", (sid, owner))
    return bool(cur.fetchone()) and save(cur, owner, sid, aid, *fact, 3, manual=False)


def register_memory(bp, owned, database):
    @bp.route("/<int:sid>/memories", methods=["GET", "POST"])
    def memories(sid):
        with database() as cur:
            space = owned(cur, sid)
            cur.execute("SELECT id,name FROM private_agents WHERE space_id=%s ORDER BY name", (sid,))
            agents = dict(cur.fetchall())
            if request.method == "POST":
                form = request.form
                action = form["action"]
                if action == "settings":
                    cur.execute("UPDATE spaces SET memory_enabled=%s,memory_capture=%s WHERE id=%s",
                                ("enabled" in form, "auto" in form, sid))
                elif action == "add":
                    scope = form["scope"]
                    agent = next((key for key in agents if scope == str(key)), None)
                    if scope not in ("user","space") and agent is None:
                        abort(404)
                    save(cur, g.user, None if scope == "user" else sid, agent, form["topic"],
                         form["content"], form.get("importance", type=int), manual=True)
                elif action in ("edit","delete"):
                    cur.execute("""SELECT space_id,agent_id,topic FROM memory_items WHERE id=%s
                                   AND owner=%s AND (space_id IS NULL OR space_id=%s) FOR UPDATE""",
                                (form.get("id",type=int),g.user,sid))
                    row = cur.fetchone()
                    if not row:
                        abort(404)
                    if action == "delete":
                        cur.execute("DELETE FROM memory_items WHERE id=%s",(form["id"],))
                    else:
                        save(cur, g.user, *row, form["content"], form.get("importance",type=int), manual=True)
                else:
                    abort(400)
                return redirect(f"/account/spaces/{sid}/memories",303)
            cur.execute("SELECT id,name FROM spaces WHERE owner=%s ORDER BY id DESC",(g.user,))
            spaces = cur.fetchall()
            cur.execute("SELECT memory_enabled,memory_capture FROM spaces WHERE id=%s",(sid,))
            enabled, auto = cur.fetchone()
            cur.execute("""SELECT id,space_id,agent_id,topic,content,importance,manual,
                           updated AT TIME ZONE 'Asia/Shanghai' FROM memory_items
                           WHERE owner=%s AND (space_id IS NULL OR space_id=%s) ORDER BY updated DESC,id DESC""",
                        (g.user,sid))
            items = cur.fetchall()
        return render_template("memories.html",space=space,spaces=spaces,agents=agents,
                               enabled=enabled,auto=auto,items=items)
