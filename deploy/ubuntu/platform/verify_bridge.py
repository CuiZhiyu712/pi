"""Check space imports against temporary PostgreSQL data and offline engineering fixtures."""
from contextlib import contextmanager
from secrets import token_hex
from unittest.mock import patch
from flask import Flask, Blueprint, g
from gateway import database
from bridge import register_bridge, link
from classification import register_classification
from datasets import snapshot
from evaluations import report
from werkzeug.exceptions import Conflict


def verify(cur):
    user = "smoke_"+token_hex(8)
    cur.execute("INSERT INTO portal_users(username,password_hash,role,enabled) VALUES (%s,'','member',false)",(user,))
    cur.execute("INSERT INTO spaces(owner,name,instruction) VALUES(%s,'test','demo') RETURNING id",(user,))
    sid = cur.fetchone()[0]
    cur.execute("""INSERT INTO dataset_versions(space_id,name,version,source,fields,records)
                   VALUES (%s,'demo',1,'test','["q","a"]','[["one","a"],["two","b"]]') RETURNING id""",(sid,))
    did = cur.fetchone()[0]
    app = Flask(__name__)
    with app.app_context():
        g.user = user
        for kind in ("studio","ml","task"):
            link(cur,sid,kind,"key",did,1,dict(input=0,answer=1))
    bp = Blueprint("spaces",__name__)

    @contextmanager
    def db():
        yield cur

    def owned(cursor,space):
        assert space==sid
        return (sid,"test","demo")

    register_bridge(bp,owned,db)
    register_classification(bp,owned,db)
    app.register_blueprint(bp)

    def post(endpoint,**data):
        with app.test_request_context("/",method="POST",data=data):
            g.admin = g.member = True
            g.user = user
            return app.view_functions["spaces."+endpoint](sid)

    annotations = dict(datasetId="key",id="labels",rows=[])
    with patch("bridge.native",return_value=annotations):
        try:
            post("annotation_import",external="key")
            raise AssertionError("Accepted incomplete annotations")
        except Conflict:
            pass
        annotations["rows"] = [dict(sampleId=f"d{did}-r{i}",status="consistent",resolvedLabel="new") for i in (2,1)]
        location = post("annotation_import",external="key").location
        assert post("annotation_import",external="key").location==location
        assert snapshot(cur,sid,int(location.split("/")[-1]))[3]==[["one","new"],["two","new"]]
        assert snapshot(cur,sid,did)[3][0][1]=="a"
    items = [dict(row=i,score=dict(expected=label,actual="a",kind="correct" if i==0 else "wrong")) for i,label in enumerate(["a","b"])]
    batch = dict(id="batch",agentId="bot",version=1,rule=dict(kind="classification"),items=items)
    page = dict(reports=[batch],agents=[dict(id="bot",versions=[dict(config=dict(datasetId="key",name="demo"))])])
    with patch("classification.native",return_value=page):
        result = post("studio_result",batch="batch")
        assert report(cur,sid,int(result.location.split("/")[-1]))["accuracy"]==0.5
    ml = dict(datasetId="key",annotationVersionId="labels",rows=[dict(sample_id="one",gold_label="a",predicted_label="a")])
    with patch("classification.native",return_value=dict(result=ml)):
        result = post("engineering_result",run="a"*36)
        assert report(cur,sid,int(result.location.split("/")[-1]))["accuracy"]==1
    preview = dict(taskSet=dict(taskSetId="key",name="demo",samples=[]),target=dict(url="test",workspace="local"),
                   projectName="demo",consentId="test")
    with patch("bridge.native",return_value=preview) as mock:
        assert "demo" in post("opik_transfer",task="key",action="preview")
        mock.assert_called_once_with("evaluations/task-sets/preview",dict(taskSetId="key"))
    print("Annotation conflicts, version isolation, Studio/ML imports and preview OK")


with database() as cursor:
    try:
        verify(cursor)
    finally:
        cursor.connection.rollback()
