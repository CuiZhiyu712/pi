"""Run only against a restored rehearsal database. No external requests."""
from secrets import token_hex
from urllib.error import HTTPError
from flask import g, request
from gateway import app, database, origin
from applications import dispatch_due
from models import routed
from worker import generate
from unittest.mock import patch

user="test_"+token_hex(8)
with database() as cur:
    assert cur.connection.info.dbname.startswith("agent_check_")
    cur.execute("INSERT INTO portal_users(username,password_hash,role) VALUES(%s,'','member')",(user,))
    cur.execute("INSERT INTO spaces(owner,name,instruction) VALUES(%s,'test','test') RETURNING id",(user,))
    sid=cur.fetchone()[0]
    cur.execute("INSERT INTO private_agents(space_id,name) VALUES(%s,'agent') RETURNING id",(sid,))
    aid=cur.fetchone()[0]
    cur.execute("INSERT INTO private_agent_versions VALUES(%s,%s,1,'demo','hello','chat')",(sid,aid))
    cur.execute("INSERT INTO model_catalog VALUES ('test-fallback',true)")
    cur.execute("UPDATE published_apps SET due=NULL")

app.testing=True
client=app.test_client()
base=f"/account/spaces/{sid}/"

@app.before_request
def mock_session():
    if request.path.startswith(base):
        g.user,g.member,g.admin=user,True,False


def post(path,**data):
    return client.post(base+path,headers={"Origin":origin},data=data)


assert client.post(base+"models").status_code==403
assert post("models",scene="turn",model="unknown",limit=300).status_code==400
assert post("models",scene="turn",model="deepseek-flash",limit=300,fallback="test-fallback").status_code==303
assert post("applications",action="publish",target=f"{aid}/1",reviewed="yes").status_code==303
with database() as cur:
    cur.execute("SELECT id FROM published_apps WHERE space_id=%s",(sid,))
    pid=cur.fetchone()[0]
    cur.execute("INSERT INTO private_agent_versions VALUES(%s,%s,2,'changed','new','chat')",(sid,aid))
    cur.execute("UPDATE private_agents SET version=2 WHERE id=%s",(aid,))

token=post("applications",action="token",app=pid).text.split('id="issued">')[1].split("<")[0]
headers={"Authorization":"Bearer "+token,"Idempotency-Key":"repeat"}
url=f"/account/api/apps/{pid}"
assert client.post(url,json={"question":"hello"}).status_code==401
assert client.post(url,headers=headers,json={}).status_code==400
job=client.post(url,headers=headers,json={"question":"hello"}).json["job"]
assert client.post(url,headers=headers,json={"question":"hello"}).json=={"job":job}
assert client.post(url,headers=headers,json={"question":"other"}).status_code==409
assert client.get(url+"/"+str(job),headers=headers).json["status"]=="queued"
assert client.get(url+"/0",headers=headers).status_code==404
assert post("models",scene="turn",model="deepseek-flash",limit=500).status_code==303
calls=[]
def invoke(model,limit):
    calls.append((model,limit))
    if model=="deepseek-flash":
        raise HTTPError("",429,"",{},None)
    return "ok"

assert routed(database,(sid,"turn",job),invoke)=="ok"
assert calls==[("deepseek-flash",300),("test-fallback",300)]
with patch("worker.complete",return_value='{"label":"hello"}') as mocked:
    opts={"format":"json","max_tokens":200}
    assert generate("q",[],options=opts,scope=(sid,"turn",job))=='{"label":"hello"}'
    assert mocked.call_args.args[-1]==200
    for bad in ("[]","no JSON",'{"x":NaN}'):
        mocked.return_value=bad
        try:
            generate("q",[],options=opts)
        except ValueError:
            continue
        raise AssertionError("invalid structured answer accepted")
assert post("applications",app=pid,action="revoke").status_code==303
assert client.get(url+"/"+str(job),headers=headers).status_code==401
assert post("applications",app=pid,action="schedule",hours="1",prompt="scheduled").status_code==303
with database() as cur:
    cur.execute("UPDATE published_apps SET due=now() WHERE id=%s",(pid,))
with app.app_context():
    dispatch_due(database)
    dispatch_due(database)
with database() as cur:
    cur.execute("""SELECT c.agent_version,t.status FROM app_requests r JOIN turns t ON r.turn_id=t.id
                   JOIN conversations c ON c.id=t.chat_id WHERE r.app=%s ORDER BY t.id""",(pid,))
    assert cur.fetchall()==[(1,"cancelled"),(1,"queued")]
assert post("applications",app=pid,action="disable").status_code==303
assert post("applications",app=pid,action="token").status_code==404
for page in ("overview","models","activity","find?q=agent","runs","applications","agents","flows","datasets"):
    assert client.get(base+page).status_code==200,page
print("Pinned releases, token isolation, revocation, idempotency, schedule, routing and dashboard OK")
