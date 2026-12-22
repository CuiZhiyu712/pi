"""Offline checks for rubric validation, redaction and judge failure handling."""
from contextlib import contextmanager
import json
from unittest import TestCase, main
from unittest.mock import Mock, patch
from judge import parse_verdict, process_judgment

valid = {"准确性":5,"完整性":3,"相关性":4,"理由":"缺少退货步骤"}


class JudgeTest(TestCase):
    def test_scores(self):
        self.assertEqual(parse_verdict(json.dumps(valid)),valid)
        for bad in (True,0,6,4.5,"4",None):
            with self.assertRaises(ValueError):
                parse_verdict(json.dumps(dict(valid,准确性=bad)))
        for bad in ("","  ","\0",None,False):
            with self.assertRaises(ValueError):
                parse_verdict(json.dumps(dict(valid,理由=bad)))

    def run_job(self,allowed,answer,response):
        cur = Mock()
        cur.fetchone.return_value = (1,2,3,True,"member","要点","done","问题",answer,4,1,None)
        @contextmanager
        def database():
            yield cur
        generate = Mock(return_value=response)
        with patch("judge.authorized",return_value=allowed):
            self.assertTrue(process_judgment(database,generate))
        return generate,cur.execute.call_args.args

    def test_separate_payload(self):
        generate,(_,params) = self.run_job(True,"回复",json.dumps(valid))
        self.assertEqual(json.loads(generate.call_args.args[0]),{"问题":"问题","参考要点":"要点","待评回答":"回复"})
        self.assertEqual(params[0],"done")
        self.assertEqual(params[1].adapted,valid)

    def test_missing_answer_or_revoked(self):
        for auth,answer in [(False,"回复"),(True,None)]:
            generate,_ = self.run_job(auth,answer,"")
            generate.assert_not_called()

    def test_invalid_model_output(self):
        _,(_,params) = self.run_job(True,"回复","{}")
        self.assertEqual(params[0],"failed")
        self.assertIsNone(params[1].adapted)


if __name__=="__main__":
    main()
