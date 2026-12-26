"""Validate the private chat stream against the isolated rehearsal database only."""
import json
from email.message import Message
from io import BytesIO
from secrets import token_hex
from unittest.mock import patch
from flask import g
from gateway import app, database, origin, cache
from worker import process_turn, stream_reply

username="stream_"+token_hex(8)
with database() as cur:
    assert cur.connection.info.dbname.startswith("agent_check_")
    cur.execute("UPDATE turns SET status='cancelled' WHERE status='queued'")
    cur.execute("INSERT INTO portal_users(username,password_hash,role) VALUES(%s,'','member')",(username,))
    cur.execute("INSERT INTO spaces(owner,name,instruction) VALUES(%s,'demo','prompt') RETURNING id",(username,))
    sid=cur.fetchone()[0]

@app.before_request
def login():
    g.user,g.member,g.admin=username,True,False

client=app.test_client()
base=f"/account/spaces/{sid}/"
headers={"Origin":origin,"Accept":"application/json"}
assert client.post(base+"memory",headers=headers,data={"memory":"MY_PREFERENCE"}).status_code==200
with patch.object(cache,"lpush"):
    result=client.post(base+"send",headers=headers,data={"question":"hello","mode":"chat"})
    assert result.status_code==202
    assert client.post(base+"send",headers=headers,data={"question":"second","mode":"chat"}).status_code==429
job=result.json["job"]
path=base+f"turns/{job}/events"
with database() as cur:
    cur.execute("SELECT stream_key FROM turns WHERE id=%s",(job,))
    key=cur.fetchone()[0]
cache.setex("reply:"+key,30,"partial")
with client.get(path,buffered=False) as response:
    assert response.headers["X-Accel-Buffering"]=="no"
    iterator=iter(response.response)
    assert next(iterator).startswith(b"retry:")
    assert json.loads(next(iterator)[6:])=={"text":"partial"}
assert client.get(base+"turns/0/events").status_code==404

packets=[{"choices":[{"delta":{"reasoning_content":"private"}}]},
         {"choices":[{"delta":{"content":"你好"}}]},
         {"choices":[{"delta":{"content":"！"}}]},
         {"choices":[],"usage":{"total_tokens":8}}]
wire=b": keep-alive\n\n"+b"".join(b"data: "+json.dumps(p).encode()+b"\n\n" for p in packets)
response=BytesIO(wire+b"data: [DONE]\n\n")
response.headers=Message()
response.headers["Content-Type"]="text/event-stream; charset=utf-8"
with patch("worker.credentials") as credentials, patch("worker.urllib.request.urlopen",return_value=response) as remote:
    (credentials/"deepseek").read_text.return_value="fake"
    assert process_turn()
    payload=json.loads(remote.call_args.args[0].data)
    assert payload["stream"] and "MY_PREFERENCE" in payload["messages"][0]["content"]
assert cache.get("reply:"+key).startswith("你好")
cache.delete("reply:"+key)
events=client.get(path).data.decode()
assert "event: trace" in events and "8" in events
final=events.rsplit("data: ",1)[1]
assert json.loads(final)==dict(text="你好！",status="done",final=True,sources=[])
with database() as cur:
    cur.execute("SELECT model_calls FROM turns WHERE id=%s",(job,))
    assert cur.fetchone()[0][0]["total_tokens"]==8
try:
    stream_reply(BytesIO(wire),None)
except ValueError:
    pass
else:
    raise AssertionError("Partial answer accepted after disconnect")
print("Streaming content, hidden reasoning, reattachment, usage, memory, duplicate prevention and truncation OK")
