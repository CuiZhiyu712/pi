"""Exercise branching, fan-in, approvals and bounded retries without API requests."""
from contextlib import contextmanager
from copy import deepcopy
from threading import Barrier, Event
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
            self.row = (str(params[1]),{},"owner")
        elif "SET status=%s" in sql:
            self.state, self.waiting, result, self.error, _ = params
            self.results = deepcopy(result.adapted)

    def fetchone(self):
        return self.row


class GraphTest(TestCase):
    def test_ready_branch_does_not_wait_for_slow_sibling(self):
        job = Job([{}, {"parents":[]}, {"parents":[0]}, {"parents":[1,2]}])
        advanced = Event()

        def answer(question, docs, index, **kwargs):
            if index == "1":
                self.assertTrue(advanced.wait(3))
            if index == "2":
                advanced.set()
            return index

        process_flow(job.db, None, answer)
        self.assertEqual(job.state, "done")
        self.assertTrue(advanced.is_set())

    def test_parallel_failure_drains_siblings(self):
        job = Job([{}, {"parents":[]}, {"parents":[0,1]}])
        both = Barrier(2, timeout=3)

        def answer(question, docs, index, **kwargs):
            both.wait()
            if index == "0":
                raise ValueError()
            return "keep this"

        process_flow(job.db, None, answer)
        self.assertEqual(job.state, "failed")
        self.assertEqual(job.results[1]["answer"], "keep this")
        self.assertEqual(job.results[2]["state"], "pending")

    def test_merge_retains_all_contributors(self):
        job = Job([{}, {"parents":[]}, {"parents":[]}, {"parents":[0,1,2],"kind":"merge"}])
        replies = ["a"*6500, "b"*6500, "brief conclusion"]
        process_flow(job.db, None, lambda q, docs, index, **kwargs: replies[int(index)])
        merged = job.results[-1]["answer"]
        self.assertEqual(len(merged), 6000)
        self.assertIn("a"*2900, merged)
        self.assertIn("b"*2900, merged)
        self.assertTrue(merged.endswith("brief conclusion"))

    def test_mapping_and_merge(self):
        job = Job([{}, {"mapping":"{{input}} / {{1}}", "kind":"merge"}])
        calls = []

        def generate(question, docs, index, **metrics):
            calls.append(int(index))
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
            index=int(index)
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

    def test_supervisor(self):
        job=Job([{"kind":"supervisor"},{"parents":[0]},{"parents":[0]},{"parents":[1,2]}])
        def answer(question,docs,index,**kwargs):
            index=int(index.splitlines()[0])
            if index==0:
                return '{"2":"research","3":"review"}'
            if index==1:
                self.assertIn("research",question)
                self.assertNotIn("review",question)
            if index==3:
                self.assertIn("first",question)
                self.assertIn("second",question)
            return {1:"first",2:"second",3:"combined"}[index]
        process_flow(job.db,None,answer)
        self.assertEqual(job.results[-1]["answer"],"combined")
        with self.assertRaises(ValueError):
            Job([{"kind":"supervisor"}])

    def test_stop_and_skip(self):
        job=Job([{"repeat":3,"stop":"pass"},{"failure":"skip"},{"parents":[0],"op":"starts","term":"pass"}])
        def answer(question,docs,index,**kwargs):
            if index=="1":
                raise LookupError()
            return "PASS"
        process_flow(job.db,None,answer)
        self.assertTrue(job.results[0]["early"])
        self.assertEqual(job.results[0]["drafts"],[])
        self.assertEqual([r["state"] for r in job.results],["done","skipped","done"])

    def test_original_chain(self):
        job = Job([{},{}])
        job.steps = [{"name":"a","agent":0,"version":1,"mode":"chat"}]*2
        process_flow(job.db,None,lambda q,*args,**kwargs:q+" ok")
        self.assertIn("Demo ok",job.results[1]["answer"])


if __name__ == "__main__":
    main()
