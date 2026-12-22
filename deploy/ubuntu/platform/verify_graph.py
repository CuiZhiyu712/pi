"""Exercise branching, fan-in, approvals and bounded retries without API requests."""
from contextlib import contextmanager
from copy import deepcopy
from threading import Barrier
from unittest import TestCase, main

from flows import process_flow
from graph import configure, inputs


class Job:
    def __init__(self, rules):
        self.steps = [dict(name=str(i), agent=i, mode="chat", version=1) for i in range(len(rules))]
        configure(self.steps, rules)
        self.results = []
        self.state = "queued"

    @contextmanager
    def db(self):
        yield self

    def execute(self, sql, params=()):
        if "SELECT r.id" in sql:
            self.row = (1, 5, self.steps, "Demo", deepcopy(self.results), None)
        elif "SELECT v.instruction" in sql:
            self.row = (params[1],{})
        elif "SET status=%s" in sql:
            self.state, self.waiting, result, self.error, _ = params
            self.results = deepcopy(result.adapted)

    def fetchone(self):
        return self.row


class GraphTest(TestCase):
    def test_mapping_and_merge(self):
        job = Job([{}, {"mapping":"{{input}} / {{1}}", "kind":"merge"}])
        calls = []

        def generate(question, docs, index, **metrics):
            calls.append(index)
            return "alpha"

        process_flow(job.db, None, generate)
        self.assertEqual(calls, [0])
        self.assertEqual(job.results[1]["answer"], "Demo / alpha")
        self.assertEqual(inputs(job.steps, [{"state":"skipped"}], 1, "{{1}}"), "{{1}} / ")
        self.assertEqual(job.results[1]["calls"], [])

    def test_invalid_references(self):
        for rule in [{"mapping":"{{2}}"}, {"mapping":"{{x}}"}, {"mapping":"{{1}}","parents":[]},
                     {"mapping":"{{1}} "*7}, {"kind":"retrieve"}, {"kind":"unknown"}]:
            with self.assertRaises(ValueError):
                Job([{}, rule])

    def test_malformed(self):
        for rules in [[{"parents":[1]},{}], [{"parents":[0]}], [{"parents":[-1]}],
                      [{"repeat":4}], [{"approval":"yes"}], [{"op":"contains"}],
                      [{"parents":[False]}], [{"parents":[]},{"parents":[0,0]}]]:
            with self.assertRaises(ValueError):
                Job(rules)

    def test_parallel_join_review_and_repeat(self):
        job = Job([{}, {"parents":[]}, {"parents":[0,1],"approval":True,"repeat":2}])
        barrier = Barrier(2, timeout=4)
        calls = []

        def generate(question, docs, index, **metrics):
            metrics["calls"].append({"total_tokens":10})
            calls.append(index)
            if index < 2:
                barrier.wait()
                return ["alpha","beta"][index]
            self.assertIn("alpha",question)
            self.assertIn("beta",question)
            if calls.count(2) == 2:
                self.assertIn("draft",question)
            return "draft"

        process_flow(job.db, None, generate)
        self.assertEqual((job.state,job.waiting),("waiting",2))
        self.assertCountEqual(calls,[0,1])
        job.results[2]["state"] = "approved"
        process_flow(job.db, None, generate)
        self.assertEqual(job.state,"done")
        self.assertCountEqual(calls,[0,1,2,2])
        self.assertEqual(job.results[2]["drafts"],["draft"])
        self.assertEqual([len(result["calls"]) for result in job.results], [1,1,2])

    def test_branch_and_propagation(self):
        job = Job([{}, {"op":"contains","term":"YES"}, {"parents":[0],"op":"excludes","term":"yes"},
                   {}, {"parents":[1,3]}])
        process_flow(job.db, None, lambda *args,**kwargs:"yes")
        self.assertEqual([r["state"] for r in job.results],["done","done","skipped","skipped","done"])

    def test_fail_stop(self):
        job = Job([{},{}])
        process_flow(job.db, None, lambda *args,**kwargs: 1/0)
        self.assertEqual(job.state,"failed")
        self.assertEqual(job.results[1]["state"],"pending")

    def test_original_chain(self):
        job = Job([{},{}])
        job.steps = [{"name":"a","agent":0,"version":1,"mode":"chat"}]*2
        process_flow(job.db,None,lambda q,*args,**kwargs:q+" ok")
        self.assertIn("Demo ok",job.results[1]["answer"])


if __name__ == "__main__":
    main()
