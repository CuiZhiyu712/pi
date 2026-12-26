"""Exercise real retrieval and access revocation only on the disposable release database."""
import json
from io import BytesIO
from email.message import Message
from secrets import token_hex
from unittest.mock import patch
from flask import g
from gateway import app, database, origin, vector
from retrieval import evidence
from worker import generate

member,admin=["kb_"+token_hex(8) for _ in range(2)]
actor=member
with database() as cur:
    assert cur.connection.info.dbname.startswith("agent_check_")
    cur.execute("INSERT INTO portal_users(username,password_hash,role) VALUES (%s,'','member'),(%s,'','admin')",(member,admin))
    cur.execute("INSERT INTO spaces(owner,name,instruction) VALUES (%s,'demo','system') RETURNING id",(member,))
    sid=cur.fetchone()[0]

@app.before_request
def login():
    g.user,g.admin,g.member=actor,actor==admin,True

client=app.test_client()
base=f"/account/spaces/{sid}/"
def post(path,data,status=303):
    response=client.post(path,data=data,headers={"Origin":origin})
    assert response.status_code==status,(path,response.status_code)
    return response

private=int(post(base+"folders",dict(name="简历")).location.split("=")[1])
post(base+"docs",dict(folder=private,file=(BytesIO(b"QX991 private"),"resume.md")))
post("/account/folders",dict(action="create",name="restricted"),403)
actor=admin
shared=int(post("/account/folders",dict(action="create",name=token_hex(8))).location.split("=")[1])
post("/account/docs",dict(title="KBsecret",body="QX991 shared",folder=shared))
post("/account/docs",dict(title="excluded",body="QX991 public",folder=0))
assert client.get("/account/?folder="+str(shared)).status_code==200
actor=member
selection=["p"+str(private),"s"+str(shared)]
payload=dict(name="agent",instruction="system",mode="private",user_prompt="test {{input}}",
             libraries=selection,temperature="0",top_k="2",action="create")
post(base+"agents",payload,409)
assert client.get("/account/?folder="+str(shared)).status_code==404
assert b"KBsecret" not in post("/account/",dict(q="QX991"),200).data
actor=admin
post("/account/folders",dict(action="grant",folder=shared,username=member))
actor=member
assert b"KBsecret" in post("/account/",dict(q="QX991"),200).data
post(base+"agents",dict(payload,temperature="nan"),400)
post(base+"agents",dict(payload,top_k=11),400)
post(base+"agents",payload)
preview=post(base+"studio/preview",dict(payload,question="QX991"),200)
assert len(preview.json["docs"])==2
with database() as cur:
    cur.execute("SELECT agent_id,generation FROM private_agent_versions WHERE space_id=%s",(sid,))
    aid,options=cur.fetchone()
    def retrieve(config):
        return evidence(cur,"QX991",vector,space_id=sid,mode="private",actor=member,options=config)
    assert {text for _,text in retrieve(options)}=={"QX991 shared","QX991 private"}
    assert len(retrieve(dict(options,top_k=1)))==1
assert client.get(base+f"agents/{aid}/edit").status_code==200
response=BytesIO(b'{"choices":[{"message":{"content":"ok"}}]}')
response.headers=Message()
with patch("worker.credentials") as creds, patch("worker.urllib.request.urlopen",return_value=response) as remote:
    (creds/"deepseek").read_text.return_value="mock"
    assert generate("hello",[],"system",options=options)=="ok"
    sent=json.loads(remote.call_args.args[0].data)
    assert sent["temperature"]==0 and sent["thinking"]["type"]=="disabled"
    assert sent["messages"]==[dict(role="system",content="system"),dict(role="user",content="test hello")]
actor=admin
post("/account/folders",dict(action="revoke",folder=shared,username=member))
actor=member
post(base+"studio/preview",dict(payload,question="QX991"),409)
with database() as cur:
    assert [text for _,text in retrieve(options)]==["QX991 private"]
    assert not retrieve(dict(options,libraries=selection[1:]))
assert "已失去权限" in client.get(base+f"agents/{aid}/edit").text
print("Library selection, grants, revocation, prompt roles, temperature and top K OK")
