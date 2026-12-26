"""Check private tools, trace, memory, and catalog scope on the rehearsal database only."""
import json
from io import BytesIO
from email.message import Message
from secrets import token_hex
from unittest.mock import patch
from flask import g
from gateway import app,cache,database,origin,vector
from worker import process_turn
from actions import observe,run_actions
from retrieval import chunks

users=["action_"+token_hex(6) for _ in range(2)]
spaces=[]
with database() as cur:
    assert cur.connection.info.dbname.startswith("agent_check_")
    cur.execute("UPDATE turns SET status='cancelled' WHERE status='queued'")
    for user in users:
        cur.execute("INSERT INTO portal_users(username,password_hash,role) VALUES (%s,'','member')",(user,))
        cur.execute("INSERT INTO spaces(owner,name,instruction) VALUES (%s,'demo','test') RETURNING id",(user,))
        spaces.append(cur.fetchone()[0])

actor=users[0]
sid=spaces[0]
base=f"/account/spaces/{sid}/"
other=f"/account/spaces/{spaces[1]}/"

@app.before_request
def login():
    g.user,g.admin,g.member=actor,False,True

client=app.test_client()
def post(path,data,status=303):
    response=client.post(path,data=data,headers={"Origin":origin,"Accept":"application/json"})
    assert response.status_code==status,(response.status_code,path)
    return response

assert [i for i,_ in chunks("A"*450,200,50)]==[0,150,300]
payload=dict(action="create",name="helper",instruction="sample",tools=["clock","table"],mode="chat",
             agent_memory="personal_note",threshold="0.2",rerank="no",user_prompt="ask {{input}}")
post(base+"agents",dict(payload,tools=["shell"]),400)
post(base+"agents",dict(payload,tools=["file"]),400)
post(base+"agents",payload)
with database() as cur:
    cur.execute("SELECT id FROM private_agents WHERE space_id=%s",(sid,))
    aid=cur.fetchone()[0]
    cur.execute("""INSERT INTO dataset_versions(space_id,name,version,source,fields,records)
                   VALUES(%s,'demo',1,'test','["id"]','[["needle"]]') RETURNING id""",(sid,))
    did=cur.fetchone()[0]
    args=cur,vector,sid,actor,aid,1,dict(tools=["table"]),"table","needle"
    assert observe(*args)==[]
    cur.execute("INSERT INTO dataset_grants VALUES(%s,%s,%s,1)",(sid,did,aid))
    assert observe(*args)[0][-1]==["needle"]
    cur.execute("DELETE FROM dataset_grants WHERE dataset_id=%s",(did,))
    assert observe(*args)==[]
    cur.execute("INSERT INTO space_docs(space_id,title,body) VALUES (%s,'hello.md','local')",(sid,))
    assert observe(cur,vector,sid,actor,aid,1,dict(tools=["file"],libraries=["p0"]),"file","hello")==[("hello.md","local")]
    assert not observe(cur,vector,sid,actor,aid,1,dict(tools=["file"],libraries=["s0"]),"file","hello")
assert not run_actions(database,vector,(sid,actor,aid,1),payload,"demo",lambda m:'{"tool":"shell"}',lambda *a:None)
with patch.object(cache,"lpush"):
    job=post(base+"send",dict(agent=aid,version=1,mode="chat",question="time"),202).json["job"]

def answer(text):
    response=BytesIO(json.dumps(dict(choices=[dict(message=dict(content=text))],usage=dict(total_tokens=7))).encode())
    response.headers=Message()
    return response

with patch("worker.credentials") as creds,patch("worker.urllib.request.urlopen",side_effect=[
        answer('{"tool":"clock"}'),answer('{"tool":"finish"}'),answer("done")]) as model:
    (creds/"deepseek").read_text.return_value="mock"
    assert process_turn()
    calls=[json.loads(c.args[0].data)["messages"] for c in model.call_args_list]
    assert "+08:00" in calls[1][-1]["content"]
    assert "personal_note" in calls[-1][0]["content"]
with database() as cur:
    cur.execute("SELECT status,units,trace FROM turns WHERE id=%s",(job,))
    status,units,trace=cur.fetchone()
    assert status=="done" and units==3 and trace[-1]["total_tokens"]==21
    assert any("MCP" in step["stage"] for step in trace)
post(base+"market",dict(action="publish",agent=aid,version=1),400)
post(base+"market",dict(action="publish",agent=aid,version=1,confirmed="yes"))
with database() as cur:
    cur.execute("SELECT id FROM agent_listings WHERE space_id=%s",(sid,))
    listing=cur.fetchone()[0]
actor=users[1]
assert client.get(base+f"turns/{job}/events").status_code==404
assert client.get(other+"market").status_code==200
page=client.get(other+f"agents/new?listing={listing}").text
assert "personal_note" not in page and "ask {{input}}" in page and 'value="clock" checked' not in page
post(other+"market",dict(action="remove",listing=listing),404)
actor=users[0]
post(base+"market",dict(action="remove",listing=listing))
assert client.get(base+f"agents/new?listing={listing}").status_code==404
print("Private action loop, read scopes, MCP, quota, memory, live trace and marketplace OK")
