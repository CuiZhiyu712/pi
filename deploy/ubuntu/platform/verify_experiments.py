"""Local checks for snapshot transforms, paging, comparison and retrieval. No network or model calls."""
import unittest
from contextlib import nullcontext
from unittest.mock import Mock, patch

from flask import Blueprint, Flask, g, render_template
from werkzeug.datastructures import MultiDict
from werkzeug.exceptions import BadRequest, Conflict

from datasets import register_datasets, sync_rows, transform
from experiments import citations, differences, failed_rows, register_experiments, samples
from retrieval import Match, rerank


class ExperimentChecks(unittest.TestCase):
    def setUp(self):
        self.app = Flask(__name__)
        self.app.testing = True
        self.cursor = Mock()
        self.cursor.fetchall.return_value = []
        self.cursor.fetchone.return_value = (0,1,1,2)
        self.space = (1,"测试")
        self.data = ("基准",1,["问题","答案"],[["q","A"],["p","B"]],"来源")
        self.ml = dict(id=4,did=3,grading="classification",title="模型",count=2,macro=0.5,
                       rows=[["d3-r2","B","B"],["d3-r1","A","B"]])
        bp = Blueprint("spaces",__name__)
        owned = Mock(return_value=self.space)
        db = Mock(return_value=nullcontext(self.cursor))
        register_datasets(bp,owned,db,None,None)
        register_experiments(bp,owned,db)
        self.app.register_blueprint(bp)
        self.client = self.app.test_client()

        @self.app.before_request
        def identify():
            g.user = "demo"
            g.member = True

    def test_clean(self):
        records = [["  X ", "A"],["X","B"],["Y",None],["Z",""]]
        form = MultiDict(dict(trim="on",first=1,last=4,unique="on",mask="1",complete="on",
                              label="W",number=2,column=0))
        _,rows,numbers = transform(["id","secret"],records,form)
        self.assertEqual(rows,[["X","***"],["W","***"]])
        self.assertEqual(records[0],["  X ","A"])
        self.assertEqual(numbers,[1,2])
        form["label"] = ""
        self.assertEqual(transform(["id","secret"],records,form)[2],[1])
        form["last"] = "invalid"
        with self.assertRaises(BadRequest):
            transform(["id","secret"],records,form)

    def test_sync(self):
        rows = [[1,"A"],[2,"B"],[3,"C"]]
        self.assertEqual(sync_rows(rows,[[3,"X"],[2,"B"],[4,"Z"]],0),([3,2,None],1,1,1))
        self.assertEqual(sync_rows(rows,rows[::-1],0),([3,2,1],0,0,0))
        for incoming in ([[1],[1]],[[None]],[[" "]]):
            with self.assertRaises(BadRequest):
                sync_rows(rows,incoming,0)

    def test_paging(self):
        data = ("d",1,["key"],[[str(n)] for n in range(21)],"local")
        with patch("datasets.snapshot",return_value=data):
            response = self.client.post("/1/datasets/3/rows",data=dict(offset=20))
            self.assertEqual(response.json,dict(total=21,rows=[[20,["20"]]]))
            response = self.client.post("/1/datasets/3/rows",data=dict(offset=0,column=0,keyword="12"))
            self.assertEqual(response.json,dict(total=1,rows=[[12,["12"]]]))
            self.assertEqual(self.client.post("/1/datasets/3/rows",data=dict(offset=-1)).status_code,400)
        with self.app.test_request_context("/1/datasets/3"):
            g.user="demo"
            html = render_template("datasets.html",space=self.space,data=data,did=3,sources={},
                                   quality=dict(incomplete=0,duplicates=0),lineage=None)
            self.assertNotIn('["20"]',html)

    def test_scope(self):
        rows = samples(self.ml,self.data[3],0,1,0)
        left = dict(did=3,grading="classification",scope=(0,1,1,2),rows=rows)
        other = {1:dict(rows[1],answer="A"),2:rows[2]}
        self.assertEqual(differences(left,dict(left,rows=other)),{1})
        for changes in (dict(did=2),dict(grading="exact"),dict(scope=(1,0,1,2)),dict(rows={1:rows[1]}),
                        dict(rows={1:dict(rows[1],expected="X"),2:rows[2]})):
            with self.assertRaises(Conflict):
                differences(left,dict(left,**changes))
        self.assertEqual(failed_rows(rows),[1])
        rows[1]["review"] = dict(passed=True)
        self.assertEqual(failed_rows(rows),[])
        self.assertFalse(rows[1]["passed"])

    def test_routes(self):
        with patch("experiments.report",return_value=self.ml),patch("experiments.snapshot",return_value=self.data):
            response = self.client.get("/1/experiments/4?other=5")
            self.assertIn("原始通过率",response.get_data(as_text=True))
            form = dict(number=1,reason="错分",decision="fail",slot=0)
            self.assertEqual(self.client.post("/1/experiments/4/review",data=form).status_code,303)
            self.assertEqual(self.client.post("/1/experiments/4/review",data=dict(form,number=3)).status_code,404)
            with patch("experiments.save_version",return_value=9) as save:
                response = self.client.post("/1/experiments/4/regression",data=dict(slot=0))
                self.assertEqual(response.location,"/account/spaces/1/datasets/9")
                self.assertEqual(save.call_args.args[5:],([["q","A"]],3,[1],4))

    def test_agent_comparison(self):
        results = [dict(answer="A[1]",label="需改进",verdict={"准确性":3}),
                   dict(answer="A[1]",label="通过",verdict={"准确性":5})]
        cases = {1:dict(prompt="q",expected="A",results=results)}
        scores = [dict(title="助手",version=v,calls=1,ms=30) for v in (1,2)]
        report = dict(did=3,grading="judge_v1",count=1,cases=cases,scores=scores,pending=0)
        self.cursor.fetchone.return_value = (0,1,1,1)
        self.cursor.fetchall.side_effect = [[],[],[(1,1)],[],[],[(1,1)]]
        with patch("experiments.report",return_value=report),patch("experiments.snapshot",return_value=self.data):
            html = self.client.get("/1/experiments/4?other=4&target=1&diff=1").get_data(as_text=True)
            self.assertIn("1 个原始结果有差异",html)
            self.assertIn("RAG 引用覆盖率 100.0%",html)
            self.assertIn("保存回归集（1）",html)
        with self.assertRaises(Conflict):
            samples(dict(report,pending=1),self.data[3],0,1,0)

    def test_sync_route(self):
        self.cursor.fetchone.side_effect = [("orders",),("orders",),(3,),("orders",),(9,)]
        with patch("datasets.snapshot",return_value=self.data),patch("datasets.read_view") as view,\
                patch("datasets.save_version",return_value=9) as save:
            view.return_value = self.data[2:4]
            url = "/1/datasets/3/sync"
            self.assertIn("unchanged=1",self.client.post(url,data=dict(key=0)).location)
            save.assert_not_called()
            view.return_value = (self.data[2],[["p","C"],["x","D"]])
            self.assertEqual(self.client.post(url,data=dict(key=0)).location,"/account/spaces/1/datasets/9")
            self.assertEqual(save.call_args.args[-2:],(3,[2,None]))
            self.assertEqual(self.client.post(url,data=dict(key=0)).status_code,409)
            save.assert_called_once()

    def test_retrieval(self):
        hits = [Match(1,"政策",0,"出差",0.6,True),Match(2,"报销流程",0,"出差报销",0.57,True)]
        self.assertEqual(rerank("出差报销",hits,1)[0].doc,2)
        rows = {1:dict(answer="[2]"),2:dict(answer="[3]"),3:dict(answer="无")}
        self.assertEqual(citations(rows,[(1,2),(2,2),(3,0)]),(1,2))
        self.assertNotIn("cited",rows[3])


if __name__ == "__main__":
    unittest.main()
