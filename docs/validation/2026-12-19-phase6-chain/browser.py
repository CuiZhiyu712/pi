"""Exercise the built workbench with an isolated profile and no model credentials."""
import hashlib
import json
import os
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright

dist = Path("packages/personal-web/dist").resolve()
out = Path(tempfile.mkdtemp(prefix="chain-results-"))
print(out, flush=True)
report = {"posts": []}
errors = []


class JavaFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        run = dict(runId="engineering-1", repositoryId="fixture", mode="INTERACTIVE",
                   status="COMPLETED", stage="COMPLETED", startedAt="2026-12-19T00:00:00Z")
        patch = "-return 2;\n+return 4;\n"
        artifact = dict(artifactId="patch", runId=run["runId"], repositoryId=run["repositoryId"],
                        kind="PATCH_DIFF", version=1, contentBytes=len(patch.encode()),
                        sha256=hashlib.sha256(patch.encode()).hexdigest(), mediaType="text/x-diff; charset=utf-8")
        routes = {
            "/api/engineering-runs": dict(items=[run], page=0, size=100, totalElements=1, totalPages=1),
            "/api/engineering-runs/engineering-1/workbench": dict(run, latestArtifacts=[artifact]),
            "/api/engineering-runs/engineering-1/verification": [
                dict(attempt=n, phaseIndex=0, phase="TARGETED_TESTS", processOutcome="EXITED",
                     exitCode=2-n, tests=1, failures=2-n, errors=0, skipped=0) for n in (1, 2)
            ],
            "/api/artifacts/patch/versions/1": dict(metadata=artifact, content=patch)
        }
        body = json.dumps(routes[self.path.split("?")[0]]).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def java_fixture():
    with ThreadingHTTPServer(("127.0.0.1", 0), JavaFixture) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield "http://127.0.0.1:" + str(server.server_port)
        finally:
            server.shutdown()
            thread.join()


@contextmanager
def host(cwd, java_url=None):
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "ComSpec", "TEMP", "TMP", "WINDIR") if k in os.environ}
    env.update(dict.fromkeys(("USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA"), str(root)))
    env["PI_OFFLINE"] = "1"
    if java_url:
        env["PERSONAL_AGENT_DEERFLOW_URL"] = java_url
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = str(sock.getsockname()[1])
    url = "http://127.0.0.1:" + port
    proc = subprocess.Popen(["node", str(dist / "server.js"), "--port", port, "--agent-dir", str(profile),
                             "--cwd", str(cwd)], env=env, cwd=cwd, stdout=subprocess.DEVNULL)
    context = browser.new_context(viewport={"width": 1440, "height": 1080})
    context.on("request", lambda req: report["posts"].append(req.url.removeprefix(url)) if req.method == "POST" else None)
    try:
        for _ in range(300):
            if proc.poll() is not None:
                raise RuntimeError("Server exited")
            try:
                with urlopen(url + "/api/state", timeout=1) as res:
                    assert Path(json.load(res)["workspace"]["path"]) == cwd
                break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("Server did not start")
        yield context, url
    finally:
        proc.kill()
        proc.wait(timeout=10)
        context.close()


def connect(context, url):
    page = context.new_page()
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.set_default_timeout(15000)
    page.goto(url)
    page.locator("#connection.connected").wait_for()
    return page


def post(button):
    with page.expect_response(lambda r: r.url == url + "/api/studio" and r.request.method == "POST") as result:
        page.click("#studio-" + button)
    assert result.value.ok, result.value.text()
    expect(page.locator("#studio-editor")).to_be_enabled()
    return result.value.json()


with tempfile.TemporaryDirectory() as temp, sync_playwright() as p:
    root = Path(temp)
    profile = root / "profile"
    profile.mkdir()
    repo = root / "repo"
    repo.mkdir()
    browser = p.chromium.launch(channel="chrome", args=["--disable-background-networking"])
    with java_fixture() as endpoint, host(repo, endpoint) as (context, url):
        page = connect(context, url)
        page.on("dialog", lambda dialog: dialog.accept())
        page.click('[data-page="agent-data"]')
        page.click("#studio-example")
        dataset = post("import")["datasets"][0]
        page.click("#studio-design")
        page.click("#studio-template")
        page.fill("#studio-name", "缺陷分级")
        page.select_option("#studio-dataset", dataset["id"])
        checks = page.locator("#studio-mapping input[type=checkbox]")
        expect(checks.nth(2)).to_be_disabled()
        checks.first.check()
        page.locator("#studio-mapping input:not([type=checkbox])").first.fill("issue")
        post("save")
        expect(page.locator("#studio-preview")).to_contain_text("无法登录")
        assert json.loads(page.inner_text("#studio-preview")) == {"issue": "无法登录"}
        post("publish")

        page.click("#studio-template")
        page.fill("#studio-name", "复核分级")
        page.select_option("#studio-dataset", dataset["id"])
        checks.first.check()
        checks.nth(1).check()
        post("save")
        post("publish")
        page.click("#studio-chain-jump")
        page.select_option("#studio-chain-step-0", "1")
        page.click("#studio-chain-add")
        page.select_option("#studio-chain-step-1", "0")
        page.select_option("#studio-chain-alias-1", "description")
        page.check("#studio-chain-confirm-1")
        page.select_option("#studio-chain-rule", "classification")
        chain = post("chain-publish")["chains"][0]
        assert chain["steps"][0]["agentId"] != chain["steps"][1]["agentId"]
        page.select_option("#studio-chain-row", "1")
        page.click("#studio-deerflow-heading")
        page.click("#studio-deerflow-load")
        page.click("#studio-deerflow-view")
        expect(page.locator("#studio-deerflow-tests")).to_contain_text("尝试 2")
        expect(page.locator("#studio-deerflow-patch")).to_contain_text("+return 4;")
        page.check("#studio-deerflow-link")
        waiting = post("chain-start")["chainRuns"][0]
        assert waiting["externalRunId"] == "engineering-1" and "return 4" not in json.dumps(waiting)
        assert waiting["status"] == "waiting" and waiting["next"] == 2 and "result" not in waiting
        assert len(waiting["attempts"]) == 2
        expect(page.locator("#studio-chain-report")).to_contain_text("等待人工确认")
        first = post("chain-batch-start")["chainBatches"][0]["runs"]
        assert len(first) == 1 and first[0]["status"] == "waiting"
        assert "score" not in first[0]
    posts = len(report["posts"])
    with host(repo) as (context, url):
        page = connect(context, url)
        page.on("dialog", lambda dialog: dialog.accept())
        page.click('[data-page="studio"]')
        expect(page.locator("#studio-chain-report")).to_contain_text("等待人工确认")
        assert len(report["posts"]) == posts
        done = post("chain-resume")["chainRuns"][0]
        assert done["status"] == "succeeded" and done["id"] == waiting["id"]
        assert done["externalRunId"] == waiting["externalRunId"]
        assert done["attempts"] == waiting["attempts"] and done["approvals"] == [1]
        assert done["score"]["kind"] == "correct" and json.loads(done["result"]) == {"severity":"P0"}
        expect(page.locator("#studio-chain-report")).to_contain_text("已保存结果")
        expect(page.locator("#studio-chain-resume")).to_be_hidden()
        expect(page.locator("#studio-chain-batch-report")).to_contain_text("等待人工确认")
        second = post("chain-batch-resume")["chainBatches"][0]["runs"]
        assert second[0]["attempts"] == first[0]["attempts"] and second[1]["status"] == "waiting"
        completed = post("chain-batch-resume")["chainBatches"][0]["runs"]
        assert completed[1]["attempts"] == second[1]["attempts"]
        assert all(row["approvals"] == [1] and row["score"]["kind"] == "correct" for row in completed)
        expect(page.locator("#studio-chain-batch-report")).to_contain_text("已评分 2/2")
        expect(page.locator("#studio-chain-batch-resume")).to_be_hidden()
        report["batch"] = [row["score"]["kind"] for row in completed]
        page.set_viewport_size({"width": 1440, "height": 1900})
        page.locator("#studio-chain-controls").screenshot(path=out / "chain.png")
        page.reload()
        page.locator("#connection.connected").wait_for()
        page.click('[data-page="studio"]')
        expect(page.locator("#studio-chain-report")).to_contain_text("已保存结果")
        expect(page.locator("#studio-chain-run option")).to_have_count(1)
        page.set_viewport_size({"width":390,"height":844})
        page.wait_for_timeout(500)
        assert page.locator("#studio-page").evaluate("el => el.scrollWidth <= el.clientWidth + 1")
        assert len(report["posts"]) == posts + 3 and not errors, errors
        page.click("#studio-chain-copy")
        page.select_option("#studio-chain-alias-1", "title")
        page.uncheck("#studio-chain-confirm-1")
        assert post("chain-publish")["chains"][0]["version"] == 2
        variants = post("chain-batch-start")["chainBatches"]
        assert [row["score"]["kind"] for row in variants[0]["runs"]] == ["correct", "wrong"]
        page.select_option("#studio-chain-baseline", variants[1]["id"])
        comparison = page.locator("#studio-chain-comparison")
        expect(comparison).to_contain_text("共同评分 2/2 行 · 退步 1 行 · 改进 0 行")
        regression = page.locator("#studio-chain-batch-report details").nth(1)
        regression.locator("summary").click()
        expect(regression).to_contain_text("基线 · P0")
        expect(regression).to_contain_text("实际 P2")
        assert page.locator("#studio-page").evaluate("el => el.scrollWidth <= el.clientWidth + 1")
        assert len(report["posts"]) == posts + 5 and not errors, errors
        report["comparison"] = comparison.inner_text()
        page.locator("#studio-chain-batch").screenshot(path=out / "comparison.png")
        expect(page.locator("#studio-chain-review-0")).to_have_count(0)
        expect(page.locator("#studio-chain-regression")).to_be_disabled()
        page.check("#studio-chain-review-1")
        page.fill("#studio-chain-regression-name", "工单复测")
        page.select_option("#studio-chain-baseline", "")
        expect(page.locator("#studio-chain-review-1")).to_be_checked()
        saved = post("chain-regression")["datasets"][0]
        assert saved["name"] == "工单复测" and saved["rows"] == [dataset["rows"][1]]
        assert saved["fields"] == dataset["fields"]
        expect(page.locator("#studio-chain-regression")).to_be_disabled()
        page.reload()
        page.locator("#connection.connected").wait_for()
        page.click("#menu-toggle")
        page.click('[data-page="studio"]')
        expect(page.locator("#studio-dataset option", has_text="工单复测")).to_have_count(1)
        assert len(report["posts"]) == posts + 6 and not errors, errors
        report["regression"] = dict(name=saved["name"], rows=len(saved["rows"]))
        page.select_option("#studio-chain-version", chain["id"])
        expect(page.locator("#studio-chain-rebind")).to_be_disabled()
        page.select_option("#studio-chain-retest-data", saved["id"])
        rebound = post("chain-rebind")
        assert rebound["chains"][0]["version"] == 3 and len(rebound["chainBatches"]) == 2
        assert all(agent["activeVersion"] == 1 and agent["draft"]["datasetId"] == dataset["id"]
                   and agent["versions"][1]["config"]["datasetId"] == saved["id"] for agent in rebound["agents"])
        expect(page.locator("#studio-chain-spec")).to_contain_text("工单复测")
        expect(page.locator("#studio-chain-batch-start")).to_contain_text("评测全部 1 行")
        retest = post("chain-batch-start")["chainBatches"][0]
        assert retest["runs"][0]["status"] == "waiting"
        reviewed = post("chain-batch-resume")["chainBatches"][0]
        assert len(reviewed["runs"]) == 1 and reviewed["runs"][0]["score"]["kind"] == "correct"
        expect(page.locator("#studio-chain-baseline option")).to_have_count(1)
        assert len(report["posts"]) == posts + 9 and not errors, errors
        report["retest"] = reviewed["runs"][0]["score"]
        report.update(steps=2, before=waiting["status"], after=done["status"], result=done["result"],
                      score=done["score"], externalRunId=done["externalRunId"], replay=False, errors=errors)
    browser.close()

(out / "result.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print(report)
