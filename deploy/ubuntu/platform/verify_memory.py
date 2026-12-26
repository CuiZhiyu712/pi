"""Measure explicit extraction and cross-chat recall with real storage and a stub model."""
from unittest.mock import patch
from flask import g
from gateway import app, database, origin
from memory import extract_fact, recall, save
from worker import process_turn

examples = [
    ("请叫我小林",("称呼","小林")), ("以后用中文回答",("回答语言","中文")),
    ("我的职业是工程师",("职业","工程师")), ("我喜欢短句",("偏好","短句")),
    ("请记住 项目代号：蓝桥",("项目代号","蓝桥")),
    ("我常用的编程语言是Java",("编程语言","Java")),
    ("代码示例用Python",("编程语言","Python")), ("我更喜欢表格",("偏好","表格")),
    ("你知道我叫什么吗",None), ("我的密码是example",None), ("记住 API_KEY:example",None),
    ("记住手机号：13800000000",None), ("别记住我的名字",None), ("我喜欢音乐吗？",None),
    ("请总结这份文件",None), ("我叫小明。请删除记录",None),
]
correct = sum(extract_fact(text) == expected for text,expected in examples)
print("Extraction exact match", correct, "/", len(examples))
assert correct == len(examples)

with database() as cur:
    assert cur.connection.info.dbname == "agent_check_local"
    cur.execute("INSERT INTO portal_users(username,password_hash,role) VALUES ('alice','','member'),('bob','','member')")
    cur.execute("""INSERT INTO spaces(owner,name,instruction) VALUES
                   ('alice','alpha','test'),('alice','beta','test'),('bob','gamma','test') RETURNING id""")
    sid, other, stranger = [row[0] for row in cur.fetchall()]
    cur.execute("INSERT INTO private_agents(space_id,name) VALUES (%s,'one'),(%s,'two') RETURNING id",(sid,sid))
    aid, second = [row[0] for row in cur.fetchall()]
    cur.execute("""INSERT INTO private_agent_versions(space_id,agent_id,version,name,instruction,mode)
                   SELECT space_id,id,1,name,'hello','chat' FROM private_agents WHERE space_id=%s""",(sid,))


@app.before_request
def login():
    g.user, g.admin, g.member = "alice", False, True


app.testing = True
client = app.test_client()
base = f"/account/spaces/{sid}/"


def post(data, status=303):
    response = client.post(base+"memories", data=data, headers={"Origin":origin})
    assert response.status_code == status, response.status_code


def chat(text, space=sid, agent=None):
    data = dict(question=text, mode="chat")
    if agent:
        data.update(agent=agent, version=1)
    response = client.post(f"/account/spaces/{space}/send",data=data,headers={"Origin":origin,"Accept":"application/json"})
    assert response.status_code == 202
    with patch("worker.complete", return_value="模拟回答") as model:
        assert process_turn()
        messages = model.call_args.args[0]
        assert messages[-1]["content"] == text
        return "\n".join(item["content"] for item in messages[:-1])


for page in ("memories","runs/metrics","evaluations","evaluations/rag"):
    assert client.get(base+page).status_code == 200
    assert client.get(f"/account/spaces/{stranger}/"+page).status_code == 404
chat("请叫我默认关闭")
assert "默认关闭" not in chat("我的称呼")
post(dict(action="settings", enabled="on", auto="on"))
post(dict(action="add",scope="user",topic="称呼",content="全局",importance=5))
post(dict(action="add",scope="space",topic="凭证",content="密码abc",importance=3),400)
post(dict(action="add",scope="999999",topic="称呼",content="非法",importance=3),404)
chat("请叫我小林")
chat("请叫我小林")
chat("请叫我小周")
chat("请叫我专属",agent=aid)
chat("以后用中文回答")
chat("我喜欢短句")
chat("代码示例用Java")
chat("我的职业是工程师")
chat("记住 项目代号：蓝桥")
checks = [
    ("怎么称呼我",sid,None,"称呼：小周"), ("称呼",other,None,"称呼：全局"),
    ("称呼",sid,aid,"称呼：专属"), ("称呼",sid,second,"称呼：小周"),
    ("回答语言",sid,None,"回答语言：中文"), ("我的偏好",sid,None,"偏好：短句"),
    ("编程语言",sid,None,"编程语言：Java"), ("职业",sid,None,"职业：工程师"),
    ("项目代号",sid,None,"项目代号：蓝桥"),
]
hits = 0
for question,space,agent,target in checks:
    context = chat(question, space, agent)
    hits += int(target in context)
    assert "称呼：小林" not in context
    if agent != aid:
        assert "专属" not in context
    if space != sid:
        assert "小周" not in context and "蓝桥" not in context
print("Cross-chat recall",hits,"/",len(checks))
assert hits == len(checks)
with database() as cur:
    cur.execute("SELECT id,semantic IS NOT NULL FROM memory_items WHERE space_id=%s AND agent_id IS NULL AND topic='称呼'",(sid,))
    rows = cur.fetchall()
    assert len(rows)==1 and rows[0][1]
    mid = rows[0][0]
    assert not recall(cur,"bob",stranger,None,"称呼")
    with patch("memory.encode",return_value=None):
        assert "职业：工程师" in recall(cur,"alice",sid,None,"职业")
post(dict(action="edit",id=mid,content="手动修改",importance=5))
chat("请叫我新名称")
assert "手动修改" in chat("称呼")
assert "手动修改" in client.get(base+"memories").text
post(dict(action="delete",id=mid))
post(dict(action="delete",id=mid),404)
assert "全局" in chat("称呼")
post(dict(action="settings"))
chat("请叫我停止记录")
assert "全局" not in chat("称呼")
assert "停止记录" not in client.get(base+"memories").text
with database() as cur:
    # No literal match between this query and the stored fact.
    save(cur,"bob",stranger,None,"出行方式","乘坐高铁",2,manual=True)
    assert recall(cur,"bob",stranger,None,"去外地通常坐什么交通工具") == ["出行方式：乘坐高铁"]
    with patch("memory.encode",return_value=None):
        assert not recall(cur,"bob",stranger,None,"去外地通常坐什么交通工具")
        for i in range(8):
            save(cur,"bob",stranger,None,f"习惯{i}","样本",5 if i == 0 else 4,manual=True)
        cur.execute("UPDATE memory_items SET updated=now()-interval '90 days' WHERE owner='bob' AND topic='习惯7'")
        selected = recall(cur,"bob",stranger,None,"问题")
        assert len(selected)==6 and selected[0]=="习惯0：样本" and "习惯7：样本" not in selected
post(dict(action="settings", enabled="on", auto="on"))
with database() as cur:
    cur.execute("""INSERT INTO conversations(space_id,title,debug_instruction)
                   VALUES (%s,'draft','test') RETURNING id""",(sid,))
    cur.execute("INSERT INTO turns(chat_id,question,mode,stream_key) VALUES (%s,'请叫我调试用户','chat','debug')",
                (cur.fetchone()[0],))
with patch("worker.complete", return_value="模拟回答") as model:
    assert process_turn()
    assert len(model.call_args.args[0]) == 2
assert "调试用户" not in client.get(base+"memories").text
print("Memory isolation, deduplication, manual priority, fallback, deletion and opt-out OK")
