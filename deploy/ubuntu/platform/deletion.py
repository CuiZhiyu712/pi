"""Delete unused workspace resources without cascading into conversation or run history."""
from flask import abort, redirect, request
from psycopg2.extras import Json
from bridge import lock
from unified import audit


def register_deletion(bp, owned, database):
    @bp.post("/<int:sid>/agents/<int:aid>/delete")
    def delete_agent(sid, aid):
        with database() as cur:
            owned(cur, sid)
            lock(cur, sid)
            cur.execute("SELECT name,version FROM private_agents WHERE space_id=%s AND id=%s FOR UPDATE", (sid, aid))
            name = check_version(cur.fetchone())
            # Lock all versions before checking references that use foreign keys.
            cur.execute("SELECT version FROM private_agent_versions WHERE space_id=%s AND agent_id=%s FOR UPDATE", (sid, aid))
            cur.execute("SELECT name FROM workflows WHERE space_id=%s AND steps @> %s LIMIT 1",
                        (sid, Json([{"agent": aid}])))
            flow = cur.fetchone()
            if flow:
                abort(409, f"工作流「{flow[0]}」正在使用该智能体，请先移除节点并保存，或删除该工作流。")
            cur.execute("""SELECT 1 FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
                           WHERE w.space_id=%s AND r.steps @> %s LIMIT 1""", (sid, Json([{"agent": aid}])))
            if cur.fetchone():
                abort(409, "工作流运行记录引用了该智能体，暂不能删除。")
            cur.execute("SELECT 1 FROM published_apps WHERE space_id=%s AND agent_id=%s AND enabled", (sid, aid))
            if cur.fetchone():
                abort(409, "请先在应用中心停用该智能体的所有已发布版本。")
            cur.execute("SELECT 1 FROM resource_shares WHERE space_id=%s AND kind='agent' AND resource_id=%s", (sid, aid))
            if cur.fetchone():
                abort(409, "请先撤销该智能体的共享。")
            cur.execute("SELECT 1 FROM conversations WHERE space_id=%s AND agent_id=%s LIMIT 1", (sid, aid))
            if cur.fetchone():
                abort(409, "已有对话或评测记录引用了该智能体，为保留历史暂不能删除。")
            cur.execute("DELETE FROM studio_drafts WHERE space_id=%s AND agent=%s", (sid, aid))
            cur.execute("""DELETE FROM resource_links WHERE space_id=%s AND local_id=%s
                           AND kind IN ('agent','draft','copy-agent')""", (sid, aid))
            cur.execute("DELETE FROM private_agents WHERE space_id=%s AND id=%s", (sid, aid))
            audit(cur, sid, "删除智能体", f"#{aid} {name}")
        return deleted(f"/account/spaces/{sid}/agents")

    @bp.post("/<int:sid>/flows/<int:fid>/delete")
    def delete_flow(sid, fid):
        with database() as cur:
            owned(cur, sid)
            lock(cur, sid)
            cur.execute("SELECT name,revision FROM workflows WHERE space_id=%s AND id=%s FOR UPDATE", (sid, fid))
            name = check_version(cur.fetchone())
            cur.execute("SELECT 1 FROM workflow_runs WHERE workflow_id=%s LIMIT 1", (fid,))
            if cur.fetchone():
                abort(409, "该工作流已有运行或评测记录，为保留历史暂不能删除。")
            cur.execute("DELETE FROM workflows WHERE space_id=%s AND id=%s", (sid, fid))
            audit(cur, sid, "删除工作流", f"#{fid} {name}")
        return deleted(f"/account/spaces/{sid}/flows")


def check_version(row):
    if not row:
        abort(404)
    if row[1] != request.form.get("version", type=int):
        abort(409, "版本已变化，请刷新页面核对后再删除。")
    return row[0]


def deleted(path):
    if request.accept_mimetypes.best == "application/json":
        return {"location": path}
    return redirect(path, 303)
