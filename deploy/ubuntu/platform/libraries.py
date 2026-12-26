"""Private folders belong to a space. Named shared folders require an explicit grant."""
from flask import abort, g, redirect, request


def folders(cur, sid, actor):
    if sid is not None:
        cur.execute("SELECT id,name FROM knowledge_folders WHERE space_id=%s ORDER BY name", (sid,))
        return {0:"默认私人库", **dict(cur.fetchall())}
    cur.execute("""SELECT f.id,f.name FROM knowledge_folders f JOIN portal_users u ON u.username=%s
                   WHERE f.space_id IS NULL AND u.enabled AND (u.role='admin' OR EXISTS
                   (SELECT FROM folder_readers r WHERE r.folder=f.id AND r.username=u.username))
                   ORDER BY f.name""", (actor,))
    return {0:"公共库（所有登录用户）", **dict(cur.fetchall())}


def choices(cur, sid):
    return {scope:folders(cur,space,g.user) for scope,space in (("p",sid),("s",None))}


def split_options():
    size=request.form.get("size",type=int) if "size" in request.form else 400
    overlap=request.form.get("overlap",type=int) if "overlap" in request.form else 60
    if size is None or overlap is None or not 200<=size<=1200 or not 0<=overlap<=size//2:
        abort(400,"片段长度应为 200 至 1200 字，重叠不能超过片段长度的一半。")
    return size,overlap


def destination(cur, sid):
    folder = request.form.get("folder", "0")
    if not folder.isdecimal() or len(folder)>19 or int(folder) not in folders(cur,sid,g.user):
        abort(404)
    return int(folder) or None


def create_folder(cur, sid):
    name=request.form["name"].strip()
    if not 1<=len(name)<=48 or name in ("默认私人库","公共库（所有登录用户）") or "\0" in name:
        abort(400,"请输入 1 至 48 字的新库名。")
    cur.execute("""INSERT INTO knowledge_folders(space_id,name) VALUES (%s,%s)
                   ON CONFLICT DO NOTHING RETURNING id""", (sid,name))
    row=cur.fetchone()
    if not row:
        abort(409,"知识库名称已存在。")
    return row[0]


def register_private(bp, owned, database):
    @bp.post("/<int:sid>/folders")
    def new_folder(sid):
        with database() as cur:
            owned(cur,sid)
            folder=create_folder(cur,sid)
        return redirect(f"/account/spaces/{sid}/data?folder={folder}",303)

    @bp.post("/<int:sid>/docs/<int:doc>/move")
    def move_document(sid,doc):
        with database() as cur:
            owned(cur,sid)
            cur.execute("UPDATE space_docs SET folder=%s WHERE space_id=%s AND id=%s",
                        (destination(cur,sid),sid,doc))
            if not cur.rowcount:
                abort(404)
        return redirect(f"/account/spaces/{sid}/data",303)


def register_shared(app,database):
    @app.post("/account/folders")
    def shared_folder():
        if not g.admin:
            abort(403)
        action=request.form["action"]
        with database() as cur:
            if action=="create":
                folder=create_folder(cur,None)
                target=str(folder)
            else:
                folder=request.form.get("folder",type=int)
                cur.execute("SELECT id FROM knowledge_folders WHERE id=%s AND space_id IS NULL FOR UPDATE",(folder,))
                if not cur.fetchone():
                    abort(404)
                user=request.form["username"]
                cur.execute("SELECT 1 FROM portal_users WHERE username=%s AND role!='admin'",(user,))
                if not cur.fetchone():
                    abort(404)
                if action=="grant":
                    cur.execute("INSERT INTO folder_readers VALUES (%s,%s) ON CONFLICT DO NOTHING",(folder,user))
                elif action=="revoke":
                    cur.execute("DELETE FROM folder_readers WHERE folder=%s AND username=%s",(folder,user))
                else:
                    abort(400)
                target=f"{folder}/{user}"
            cur.execute("INSERT INTO portal_audit(actor,action,target) VALUES (%s,%s,%s)",
                        (g.user,"folder_"+action,target))
        return redirect(f"/account/?folder={folder}",303)
