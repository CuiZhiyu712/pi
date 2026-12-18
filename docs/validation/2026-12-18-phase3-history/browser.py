"""Run from the repo root after building personal-web. Uses only temporary profiles and a loopback provider."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
from threading import Thread
import time
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright

expect.set_options(timeout=30000)

dist = Path("packages/personal-web/dist").resolve()
out = Path(tempfile.mkdtemp(prefix="history-evidence-"))
print(out, flush=True)
report = {"posts": [], "checks": []}
requests = []
errors = []
check = "node check.cjs"


class FakeModel(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        requests.append(body)
        turn = body["messages"][-1]
        delta = {"role": "assistant"}
        if turn["role"] == "user":
            assert "edit" in [t["function"]["name"] for t in body["tools"]]
            args = {"path": "calc.cjs", "edits": [{"oldText": "return 1", "newText": "return 2"}]}
            delta["tool_calls"] = [{"index": 0, "type": "function", "id": "edit_" + str(len(requests)),
                                    "function": {"name": "edit", "arguments": json.dumps(args)}}]
            finish = "tool_calls"
        else:
            assert turn["role"] == "tool"
            delta["content"] = "local answer " + str(len(requests))
            finish = "stop"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for chunk, reason in ((delta, None), ({}, finish)):
            data = {"id": "fake", "choices": [{"index": 0, "delta": chunk, "finish_reason": reason}]}
            self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


@contextmanager
def host(cwd):
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "ComSpec", "TEMP", "TMP", "WINDIR") if k in os.environ}
    env.update(dict.fromkeys(("USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA"), str(root)))
    env["PI_OFFLINE"] = "1"
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = str(sock.getsockname()[1])
    url = "http://127.0.0.1:" + port
    proc = subprocess.Popen(["node", str(dist / "server.js"), "--port", port, "--agent-dir", str(profile),
                             "--cwd", str(cwd)], env=env, cwd=cwd, stdout=subprocess.DEVNULL)
    context = browser.new_context()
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
        # Kill the service before closing the page, including when approval is pending.
        proc.kill()
        proc.wait(timeout=10)
        context.close()


def connect(context, url):
    page = context.new_page()
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.on("dialog", lambda dialog: dialog.accept())
    page.set_default_timeout(15000)
    page.goto(url)
    page.locator("#connection.connected").wait_for()
    return page


def state(url):
    with urlopen(url + "/api/state", timeout=5) as response:
        return json.load(response)


def settings(page, url):
    with page.expect_response(url + "/api/project") as result:
        page.click('[data-page="settings"]')
    assert result.value.ok
    expect(page.locator("#project-conventions")).to_be_enabled()


def history(page, ids):
    with page.expect_response("**/api/history?*") as result:
        page.click("#history-open")
    assert result.value.ok
    runs = result.value.json()["runs"]
    assert [run["runId"] for run in runs] == ids
    rows = page.locator("#history-content details.history-run")
    expect(rows).to_have_count(len(ids))
    for row, title in zip((rows.nth(i) for i in range(len(ids))),
                          ["项目检查 · 已中断", "项目检查 · 失败", "受控对话 · 完成"][-len(ids):]):
        expect(row.locator("summary").first).to_contain_text(title)
    for run in runs[-2:]:
        assert any(step.get("decision") == "approved" for step in run["steps"]), run["steps"]
    return rows


def run():
    repo = root / "repo"
    repo.mkdir()
    calc = repo / "calc.cjs"
    initial = "module.exports = function calc() { return 1; };\n"
    calc.write_bytes(initial.encode())
    count = root / "attempts.txt"
    (repo / "check.cjs").write_text(
        "require('node:assert').equal(require('./calc.cjs')(), 2);\n"
        "require('node:fs').appendFileSync('../attempts.txt', 'X');\n"
        "console.error('fixture failure');\n"
        "process.exitCode = 17;\n")
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "add", "calc.cjs", "check.cjs"], cwd=repo, check=True)
    subprocess.run(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
                    "commit", "-q", "-m", "fixture"], cwd=repo, check=True)
    original = ("// user change\n" + initial).encode()
    calc.write_bytes(original)
    fixed = original.replace(b"return 1", b"return 2")
    with host(repo) as (context, url):
        page = connect(context, url)
        settings(page, url)
        page.fill("#project-checks", check)
        with page.expect_response(url + "/api/project") as result:
            page.click("#project-save")
        assert result.value.ok and result.value.json()["checks"] == [check]
        page.click('[data-page="conversation"]')
        page.check("#allow-tool-requests")
        page.fill("#prompt", "Fix calc to return two")
        page.click("#send-button")
        expect(page.locator("#approval-target")).to_have_text("calc.cjs")
        expect(page.locator("#approval-preview")).to_contain_text("return 2")
        assert calc.read_bytes() == original
        page.click("#approval-approve")
        page.locator("#transcript").get_by_text("local answer 2").wait_for()
        expect(page.locator("#send-button")).to_be_visible()
        page.click("#delivery-open")
        expect(page.locator("#delivery-content")).to_contain_text("通过 · 编辑文件")
        page.click('[data-close="delivery-dialog"]')
        assert calc.read_bytes() == fixed
        edited = state(url)
        session = edited["activeSessionId"]
        edit_id = edited["delivery"]["runId"]
        settings(page, url)
        page.click("#project-run-checks")
        expect(page.locator("#approval-target")).to_have_text(check)
        page.click("#approval-approve")
        expect(page.locator("#project-run-checks")).to_be_enabled()
        failed = state(url)
        assert failed["run"]["kind"] == "failed"
        failed_id = failed["delivery"]["runId"]
        assert count.read_text() == "X"
        report["checks"].append("approved edit preserved user changes; approved check failed once")

    with host(repo) as (context, url):
        page = connect(context, url)
        resumed = state(url)
        assert resumed["activeSessionId"] == session
        assert resumed["delivery"]["runId"] == failed_id
        assert resumed["previousDelivery"]["runId"] == edit_id
        assert not resumed.get("approval") and not resumed["isStreaming"]
        page.click("#delivery-open")
        content = page.locator("#delivery-content")
        expect(content).to_contain_text("失败 · node check.cjs")
        expect(content).to_contain_text("退出码 17")
        expect(content).to_contain_text("fixture failure")
        expect(content.locator(".delivery-diff")).to_contain_text("return 2")
        expect(content.locator(".delivery-preview")).to_contain_text("// user change")
        content.locator("summary").filter(has_text="失败 · node check").first.click()
        page.locator("#delivery-dialog").screenshot(path=out / "resumed.png")
        rows = history(page, [failed_id, edit_id])
        rows.last.locator("summary").first.click()
        expect(rows.last.locator(".delivery-diff")).to_contain_text("return 2")
        rows.first.locator("summary").first.click()
        expect(rows.first).to_contain_text("fixture failure")
        report["checks"].append("history confirmed original run IDs, approvals, edit and failure evidence")
        page.click('[data-close="delivery-dialog"]')
        assert count.read_text() == "X" and len(requests) == 2
        report["checks"].append("restart restored failed check and previous diff without repeating them")
        settings(page, url)
        page.click("#project-run-checks")
        expect(page.locator("#approval-dialog")).to_be_visible()
        expect(page.locator("#approval-target")).to_have_text(check)
        pending = state(url)
        assert pending["approval"]["runId"] == pending["run"]["id"]
        interrupted_id = pending["run"]["id"]

    with host(repo) as (context, url):
        page = connect(context, url)
        interrupted = state(url)
        assert interrupted["activeSessionId"] == session
        assert interrupted["run"] == {"kind": "interrupted", "id": interrupted_id}
        assert not interrupted.get("approval") and not interrupted["isStreaming"]
        expect(page.locator("#approval-dialog")).not_to_be_visible()
        page.reload()
        page.locator("#connection.connected").wait_for()
        expect(page.locator("#approval-dialog")).not_to_be_visible()
        page.click("#delivery-open")
        rows = history(page, [interrupted_id, failed_id, edit_id])
        rows.first.locator("summary").first.click()
        page.locator("#delivery-dialog").screenshot(path=out / "interrupted.png")
        assert count.read_text() == "X" and calc.read_bytes() == fixed
        assert not errors and len(requests) == 2, errors
        assert report["posts"] == ["/api/project", "/api/prompt", "/api/approval", "/api/project/checks",
                                   "/api/approval", "/api/project/checks"], report
        report["checks"].append("forced shutdown during approval recovered as interrupted without replay")
        page.click('[data-close="delivery-dialog"]')
        settings(page, url)
        ids = [interrupted_id, failed_id, edit_id]
        for _ in range(8):
            page.click("#project-run-checks")
            expect(page.locator("#approval-dialog")).to_be_visible()
            page.click("#approval-deny")
            expect(page.locator("#project-run-checks")).to_be_enabled()
            denied = state(url)["delivery"]
            assert denied["checks"][0]["status"] == "denied"
            ids.insert(0, denied["runId"])
        assert len(set(ids)) == 11
        page.click('[data-page="conversation"]')
        page.click("#delivery-open")
        for button, expected in (("当前分支执行历史", ids[:10]), ("下一页", ids[10:]), ("上一页", ids[:10])):
            with page.expect_response("**/api/history?*") as response:
                page.get_by_role("button", name=button, exact=True).click()
            assert [run["runId"] for run in response.value.json()["runs"]] == expected
            expect(rows).to_have_count(len(expected))
            for index, run_id in enumerate(expected):
                summary = rows.nth(index).locator("summary").first
                if rows.nth(index).get_attribute("open") is None:
                    summary.click()
                expect(rows.nth(index)).to_contain_text(run_id)
                summary.click()
            if button == "下一页":
                expect(page.get_by_role("button", name="下一页")).to_have_count(0)
                page.locator("#delivery-dialog").screenshot(path=out / "second-page.png")
        assert count.read_text() == "X" and len(requests) == 2 and not errors
        report["checks"].append("eight refusals added; next and previous pages verified by 11 original run IDs")
        report.update(model_requests=len(requests), command_executions=len(count.read_text()))


with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), FakeModel) as fake:
    root = Path(temp)
    profile = root / "profile"
    profile.mkdir()
    provider = {"baseUrl": f"http://127.0.0.1:{fake.server_port}/v1", "api": "openai-completions",
                "apiKey": "local-placeholder", "models": [{"id": "first"}, {"id": "second"}]}
    (profile / "models.json").write_text(json.dumps({"providers": {"smoke": provider}}))
    Thread(target=fake.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", args=["--disable-background-networking"])
            report["chrome"] = browser.version
            run()
            browser.close()
    finally:
        fake.shutdown()
report["pass"] = True
(out / "result.json").write_text(json.dumps(report, indent=2) + "\n")
print("PASS")
