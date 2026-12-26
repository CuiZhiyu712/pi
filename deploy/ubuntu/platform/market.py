"""Opt-in catalog of immutable prompt versions, without tool bindings, memory or library access."""
from flask import abort, g, redirect, render_template, request
from unified import navigation,audit


def register_market(bp,owned,database):
    @bp.route("/<int:sid>/market",methods=["GET","POST"])
    def market(sid):
        with database() as cur:
            context=navigation(cur,owned,sid)
            if request.method=="GET":
                cur.execute("""SELECT l.id,v.name,v.version,v.instruction,v.generation->>'user_prompt',
                               s.owner,l.space_id,l.agent_id FROM agent_listings l
                               JOIN private_agent_versions v USING(space_id,agent_id,version)
                               JOIN spaces s ON s.id=l.space_id JOIN portal_users u ON u.username=s.owner
                               WHERE u.enabled AND u.role IN ('member','admin') ORDER BY l.id DESC""")
                return render_template("market.html",**context,items=cur.fetchall())
            cur.execute("SELECT id FROM spaces WHERE id=%s FOR UPDATE",(sid,))
            action=request.form["action"]
            if action=="publish" and request.form.get("confirmed")=="yes":
                aid=request.form.get("agent",type=int)
                version=request.form.get("version",type=int)
                cur.execute("""SELECT 1 FROM private_agents WHERE space_id=%s AND id=%s AND version=%s""",
                            (sid,aid,version))
                if not cur.fetchone():
                    abort(409,"请刷新后重新核对要上架的版本。")
                cur.execute("DELETE FROM agent_listings WHERE space_id=%s AND agent_id=%s",(sid,aid))
                cur.execute("INSERT INTO agent_listings(space_id,agent_id,version) VALUES (%s,%s,%s)",(sid,aid,version))
                audit(cur,sid,"上架模板",f"{aid} v{version}")
            elif action=="remove":
                item=request.form.get("listing",type=int)
                cur.execute("DELETE FROM agent_listings WHERE id=%s AND space_id=%s",(item,sid))
                if not cur.rowcount:
                    abort(404)
                audit(cur,sid,"下架模板",item)
            else:
                abort(400,"请确认分享范围。")
        return redirect(f"/account/spaces/{sid}/market",303)


def import_listing(cur,listing):
    cur.execute("""SELECT v.name,v.instruction,v.generation FROM agent_listings l
                   JOIN private_agent_versions v USING(space_id,agent_id,version)
                   JOIN spaces s ON s.id=l.space_id JOIN portal_users u ON u.username=s.owner
                   WHERE l.id=%s AND u.enabled AND u.role IN ('member','admin')""",(listing,))
    row=cur.fetchone()
    if not row:
        abort(404)
    name,instruction,options=row
    safe={k:options[k] for k in ("user_prompt","format","temperature","max_tokens","top_k","threshold","rerank") if k in options}
    return (0,name[:43]+" 副本",instruction,"chat",0),safe
