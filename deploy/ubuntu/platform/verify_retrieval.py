"""Compare retrieval on temporary PostgreSQL tables without publishing documents."""
import os
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import psycopg2
from gateway import vector
from retrieval import encode, index_pending, index_shared, search

cases = [
    ("员工因公出行的交通住宿费用，需提交发票向财务申请报销。", "出差花的钱如何拿回来"),
    ("忘记登录口令时，请通过绑定的电子邮箱重置密码。", "账号进不去了，怎么找回凭证"),
    ("离职人员须在最后工作日归还门禁卡与办公电脑。", "辞职要交回哪些物品"),
    ("购买商品后七天内可无理由退货并原路退款。", "买了不喜欢能把钱要回来吗"),
    ("服务器每日凌晨三点自动创建数据库备份，保留七天。", "数据丢了可以从什么时候的副本恢复"),
    ("访客车辆可在地下二层免费停放两小时。", "来宾把车放哪儿"),
    ("配送进度可通过快递运单号查询。", "包裹到哪里了"),
    ("设备故障编号 EX-721 对应电池温度过高。", "EX-721"),
]
assert len(encode("中文检索")) == 512
conn = psycopg2.connect(host="127.0.0.1", user="personal_agent", dbname="personal_agent",
                        password=Path(os.environ["CREDENTIALS_DIRECTORY"],"postgres").read_text().strip())


@contextmanager
def db():
    with conn.cursor() as cursor:
        yield cursor


with db() as cur:
    cur.execute("""CREATE TEMP TABLE portal_docs(id bigint PRIMARY KEY,title text,body text,folder bigint);
                   CREATE TEMP TABLE portal_chunks(doc_id bigint,part int,body text,
                       embedding vector(2048),semantic vector(512),PRIMARY KEY(doc_id,part));
                   CREATE TEMP TABLE space_docs(id bigint PRIMARY KEY,title text,space_id bigint);
                   CREATE TEMP TABLE space_chunks(LIKE portal_chunks INCLUDING ALL)""")
    for doc, (body, _) in enumerate(cases, 1):
        cur.execute("INSERT INTO portal_docs VALUES (%s,'说明',%s)", (doc, body))
        index_shared(cur, doc, "说明", body, vector)
    cur.execute("INSERT INTO space_docs VALUES (1,'私有',41)")
    cur.execute("INSERT INTO space_chunks VALUES (1,0,'私有代号 KS589',%s::vector,NULL)", (vector("私有代号 KS589"),))
    for _ in range(6):
        if not index_pending(db, vector):
            break
    cur.execute("SELECT count(semantic) FROM portal_chunks")
    assert cur.fetchone()[0] == len(cases)
    baseline = hybrid = 0
    for expected, (_, query) in enumerate(cases, 1):
        cur.execute("SELECT doc_id FROM portal_chunks ORDER BY embedding <=> %s::vector LIMIT 1", (vector(query),))
        old = cur.fetchone()[0]
        hits = search(cur, query, vector, space_id=None)
        top = hits[0].doc if hits else None
        baseline += int(old == expected)
        hybrid += int(top == expected)
        print(expected, old, top, query)
    print("top1", baseline, hybrid, "of", len(cases))
    assert hybrid >= baseline and hybrid >= 6
    assert search(cur, "KS589", vector, space_id=42) == []
    assert search(cur, "KS589", vector, space_id=41)[0].semantic
    with patch("retrieval.encode", return_value=None):
        assert search(cur, "KS589", vector, space_id=41)[0].body == "私有代号 KS589"
    print("isolation and fallback OK")
    long_body = "普通说明内容。" * 450 + "仓库货位编号 XR-913。"
    cur.execute("INSERT INTO portal_docs VALUES (99,'仓库手册',%s)", (long_body,))
    for _ in range(6):
        if not index_pending(db, vector):
            break
    hit = search(cur, "XR-913", vector, space_id=None, unique_docs=True)[0]
    assert hit.doc == 99 and hit.part > 2200 and hit.semantic and "XR-913" in hit.body
    print("late passage and shared backfill OK")
conn.rollback()
conn.close()
