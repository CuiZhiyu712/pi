"""Operator-maintained model names, immutable job settings and one explicit rate-limit fallback."""
from urllib.error import HTTPError
from flask import abort, redirect, render_template, request
from unified import navigation, audit

SCENES = {"turn":"私人对话与应用","flow":"工作流","judge":"模型裁判"}


def register_models(bp,owned,database):
    @bp.route("/<int:sid>/models", methods=["GET","POST"])
    def models(sid):
        with database() as cur:
            ctx = navigation(cur,owned,sid)
            cur.execute("SELECT name FROM model_catalog WHERE enabled ORDER BY name")
            catalog = [row[0] for row in cur.fetchall()]
            if request.method=="POST":
                scene,model = request.form["scene"],request.form["model"]
                fallback = request.form.get("fallback") or None
                limit = request.form.get("limit",0,type=int)
                if (scene not in SCENES or model not in catalog or not 128<=limit<=4096
                        or fallback and (fallback not in catalog or fallback==model)):
                    abort(400,"请检查模型、备用模型和输出上限。")
                cur.execute("""INSERT INTO model_routes VALUES (%s,%s,%s,%s,%s)
                    ON CONFLICT(space_id,kind) DO UPDATE SET model=excluded.model,
                    fallback=excluded.fallback,max_tokens=excluded.max_tokens""",(sid,scene,model,fallback,limit))
                audit(cur,sid,"model_route",f"{scene}/{model}/{fallback}/{limit}")
                return redirect(request.path,303)
            cur.execute("SELECT kind,model,fallback,max_tokens FROM model_routes WHERE space_id=%s",(sid,))
            routes = {row[0]:row[1:] for row in cur.fetchall()}
        return render_template("models.html",**ctx,scenes=SCENES,routes=routes,catalog=catalog)


def routed(database,scope,invoke):
    with database() as cur:
        cur.execute("SELECT name FROM model_catalog WHERE enabled")
        enabled = {row[0] for row in cur.fetchall()}
        route = None
        if scope:
            cur.execute("""SELECT model,fallback,max_tokens FROM model_snapshots
                           WHERE space_id=%s AND kind=%s AND job=%s""",scope)
            route = cur.fetchone()
    model,fallback,limit = route or ("deepseek-flash",None,1400)
    if model not in enabled:
        raise PermissionError("Model disabled")
    try:
        return invoke(model,limit)
    except HTTPError as exc:
        if exc.code!=429 or fallback not in enabled:
            raise
        exc.close()
        return invoke(fallback,limit)
