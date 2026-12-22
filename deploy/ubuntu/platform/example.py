"""Provision the synthetic support example once for the existing administrator."""
from flask import g
from psycopg2.extras import Json
from gateway import app, database, cache, vector
from evaluations import enqueue
from graph import configure
from flows import reserve

tickets = [
    ["订单已经发出三天，快递一直停在转运中心，帮忙查一下。", "物流", "运单停滞"],
    ["鞋子买小了，想退货退款，该怎么申请？", "退换", "尺码不符"],
    ["报销用的电子发票抬头写错了，可以重开吗？", "发票", "重开发票"],
    ["快递刚到，拆箱发现杯子裂了，请给我换一个。", "退换", "破损换货"],
    ["还没下单，这款耳机有白色的吗？", "咨询", "售前咨询"],
    ["快递已经签收，请把电子发票发给我。", "发票", "签收后开票"]
]
guide = """本空间为虚构的电商售后演示，所有工单都是生成的样例。
物流处理包裹位置与运输进度。退换处理退款、换货及破损。发票处理开票与重开。咨询处理商品信息。
按用户要解决的问题分类，签收或快递字样不一定代表物流诉求。
演示步骤：先在评测中心看两个版本对比，再到智能体管理修改分流助手，在数据中心授权新版本，最后发起新评测。
工作流演示：选中一行，只勾选“工单内容”，运行“售后分流与回复”，查看分类和客服草稿。"""


def install(cur):
    cur.execute("SELECT username FROM portal_users WHERE username='admin' AND enabled AND role='admin' FOR UPDATE")
    if not cur.fetchone():
        raise RuntimeError("Active admin required")
    g.user = "admin"
    name = "示例 · 电商售后"
    cur.execute("SELECT id FROM spaces WHERE owner=%s AND name=%s", (g.user,name))
    if cur.fetchone():
        print("Space already exists. No changes.")
        return
    cur.execute("SELECT count(*) FROM spaces WHERE owner=%s", (g.user,))
    if cur.fetchone()[0] >= 20:
        raise RuntimeError("Space limit reached")
    cur.execute("INSERT INTO spaces(owner,name,instruction) VALUES (%s,%s,%s) RETURNING id",
                (g.user,name,"你是售后培训助手，请用中文解释工单处理流程。"))
    sid = cur.fetchone()[0]
    cur.execute("INSERT INTO space_docs(space_id,title,body) VALUES (%s,%s,%s) RETURNING id",
                (sid,"售后分流演示指南.md",guide))
    doc = cur.fetchone()[0]
    cur.execute("INSERT INTO space_chunks(doc_id,part,body,embedding) VALUES (%s,0,%s,%s::vector)",
                (doc,guide,vector(guide)))
    cur.execute("""INSERT INTO dataset_versions(space_id,name,version,source,fields,records)
                   VALUES (%s,'售后工单',1,'合成示例',%s,%s) RETURNING id""",
                (sid,Json(["工单内容","标准分类","场景"]),Json(tickets)))
    did = cur.fetchone()[0]
    steps = []
    for title, instructions in [
        ("工单分流", [
            "按客户主要诉求分类，只输出物流、退换、咨询中的一个词。无法归类时输出咨询。",
            "只输出物流、退换、发票、咨询之一。按客户最终诉求分类。开票或重开归发票，退款换货归退换，查件归物流，商品信息归咨询。不要标点和解释。"]),
        ("客服回复", ["根据工单和分类，用两句话回复客户并建议下一步。不捏造进度，不索要敏感信息，不承诺处理时限。"])
    ]:
        cur.execute("INSERT INTO private_agents(space_id,name,version) VALUES (%s,%s,%s) RETURNING id",
                    (sid,title,len(instructions)))
        aid = cur.fetchone()[0]
        for version, instruction in enumerate(instructions,1):
            cur.execute("""INSERT INTO private_agent_versions(space_id,agent_id,version,name,instruction,mode)
                           VALUES (%s,%s,%s,%s,%s,'chat')""", (sid,aid,version,title,instruction))
            cur.execute("INSERT INTO dataset_grants VALUES (%s,%s,%s,%s)", (sid,did,aid,version))
        steps.append(dict(agent=aid,version=len(instructions),mode="chat",name=title))
    configure(steps,[{},{}])
    cur.execute("INSERT INTO workflows(space_id,name,steps) VALUES (%s,'售后分流与回复',%s) RETURNING id",
                (sid,Json(steps)))
    fid = cur.fetchone()[0]
    agent = steps[0]["agent"]
    reserve(cur,2 * len(tickets) + 2)
    eid = enqueue(cur,sid,did,[f"{agent}/1",f"{agent}/2"],0,1,1,len(tickets))
    cur.execute("""INSERT INTO workflow_runs(workflow_id,revision,steps,prompt,cost,dataset_id,row_number)
                   VALUES (%s,1,%s,%s,2,%s,4)""", (fid,Json(steps),tickets[3][0],did))
    cur.execute("INSERT INTO portal_audit(actor,action,target) VALUES (%s,'create_example',%s)", (g.user,str(sid)))
    print(f"Space {sid}, dataset {did}, workflow {fid}, evaluation {eid}")


if __name__ == "__main__":
    with app.app_context(), database() as cursor:
        install(cursor)
    cache.lpush("knowledge:pending","example")
