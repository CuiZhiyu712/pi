"""Add one opt-in response quality comparison to the synthetic support example."""
from flask import g
from psycopg2.extras import Json
from gateway import app, database, cache
from evaluations import enqueue
from example import tickets


def install(cur):
    g.user = "admin"
    cur.execute("""SELECT s.id,w.id,w.steps FROM spaces s JOIN workflows w ON s.id=w.space_id
                   JOIN portal_users u ON u.username=s.owner WHERE s.owner=%s AND u.enabled AND u.role='admin'
                   AND s.name='示例 · 电商售后' AND w.name='售后分流与回复' AND w.revision=1 FOR UPDATE OF s""",(g.user,))
    config = cur.fetchone()
    if not config:
        raise RuntimeError("Original example required")
    sid,fid,steps = config
    if [s["name"] for s in steps]!=["工单分流","客服回复"] or any(s["mode"]!="chat" for s in steps):
        raise RuntimeError("Expected the original chat-only workflow")
    cur.execute("""SELECT count(*),count(*) FILTER(WHERE name='客服回复质量') FROM dataset_versions
                   WHERE space_id=%s""",(sid,))
    total,existing = cur.fetchone()
    if existing or total>=60:
        print("No new dataset created")
        return
    rows = [
        [tickets[2][0],"说明可通过订单发票入口或官方客服核实重开。提醒检查正确抬头，不承诺一定能重开或具体时限。"],
        [tickets[3][0],"对破损表示歉意，建议保留包装和破损照片，通过订单售后入口申请换货。不承诺审核结果。"],
        [tickets[0][0],"回应物流停滞，指导通过订单物流详情或官方客服查询。不得捏造物流状态、处理进度或到达时间。"]
    ]
    cur.execute("""INSERT INTO dataset_versions(space_id,name,version,source,fields,records)
                   VALUES (%s,'客服回复质量',1,'合成示例',%s,%s) RETURNING id""",
                (sid,Json(["工单内容","回复要点"]),Json(rows)))
    did = cur.fetchone()[0]
    for step in steps:
        cur.execute("INSERT INTO dataset_grants VALUES (%s,%s,%s,%s)",(sid,did,step["agent"],step["version"]))
    reply = steps[1]
    eid = enqueue(cur,sid,did,[f"{reply['agent']}/{reply['version']}",f"flow/{fid}/1/1"],0,1,1,len(rows),"judge_v1")
    cur.execute("INSERT INTO portal_audit(actor,action,target) VALUES (%s,'create_judge_example',%s)",(g.user,str(eid)))
    print(f"Space {sid}, dataset {did}, evaluation {eid}")


if __name__=="__main__":
    with app.app_context(), database() as cursor:
        install(cursor)
    cache.lpush("knowledge:pending","example")
