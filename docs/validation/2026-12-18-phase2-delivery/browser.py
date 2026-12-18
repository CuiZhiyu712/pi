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

dist = Path("packages/personal-web/dist").resolve()
out = Path(tempfile.mkdtemp(prefix="delivery-evidence-"))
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
        context.close()
        proc.terminate()
        proc.wait(timeout=10)


def settings(context, url):
    page = context.new_page()
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.on("dialog", lambda dialog: dialog.accept())
    page.set_default_timeout(15000)
    page.goto(url)
    page.locator("#connection.connected").wait_for()
    with page.expect_response(url + "/api/project") as result:
        page.click('[data-page="settings"]')
    assert result.value.ok
    expect(page.locator("#project-conventions")).to_be_enabled()
    return page, result.value.json()


def run():
    repo = root / "repo"
    repo.mkdir()
    calc = repo / "calc.cjs"
    initial = "module.exports = function calc() { return 1; };\n"
    calc.write_bytes(initial.encode())
    (repo / "check.cjs").write_text(
        "require('node:assert').equal(require('./calc.cjs')(), 2);\n"
        "console.log('verified two');\n")
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "add", "calc.cjs", "check.cjs"], cwd=repo, check=True)
    subprocess.run(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
                    "commit", "-q", "-m", "fixture"], cwd=repo, check=True)
    original = ("// user change\n" + initial).encode()
    calc.write_bytes(original)
    fixed = original.replace(b"return 1", b"return 2")
    with host(repo) as (context, url):
        page, _ = settings(context, url)
        page.fill("#project-checks", check)
        with page.expect_response(url + "/api/project") as result:
            page.click("#project-save")
        assert result.value.ok and result.value.json()["checks"] == [check]
        page.click('[data-page="conversation"]')
        dialog = page.locator("#approval-dialog")
        target = page.locator("#approval-target")
        content = page.locator("#delivery-content")
        for action, number in (("deny", 2), ("approve", 4)):
            print(action, flush=True)
            page.check("#allow-tool-requests")
            page.fill("#prompt", "Fix calc to return two")
            page.click("#send-button")
            expect(dialog).to_be_visible(timeout=30000)
            expect(target).to_contain_text("calc.cjs")
            expect(page.locator("#approval-preview")).to_contain_text("return 2")
            assert calc.read_bytes() == original
            dialog.screenshot(path=out / f"{action}.png", mask=[page.locator("#approval-cwd"), target])
            page.click("#approval-" + action)
            page.locator("#transcript").get_by_text("local answer " + str(number)).wait_for()
            expect(page.locator("#allow-tool-requests")).not_to_be_checked()
            assert calc.read_bytes() == (original if action == "deny" else fixed)
            page.click("#delivery-open")
            expect(content).to_contain_text("已拒绝" if action == "deny" else "通过 · 编辑文件")
            expect(content).to_contain_text("未运行")
            expect(content).to_contain_text("运行前已有的变更")
            if action == "approve":
                expect(content.locator(".delivery-preview")).to_contain_text("// user change")
                expect(content.locator(".delivery-diff")).to_contain_text("return 2")
            page.click('[data-close="delivery-dialog"]')
            report["checks"].append(f"{action} edit, existing change preserved, check not run")
        page.click('[data-page="settings"]')
        page.click("#project-run-checks")
        expect(dialog).to_be_visible()
        expect(target).to_have_text(check)
        page.click("#approval-approve")
        expect(dialog).not_to_be_visible()
        expect(page.locator("#project-run-checks")).to_be_enabled()
        page.click('[data-page="conversation"]')
        page.click("#delivery-open")
        expect(content).to_contain_text("1/1 项检查通过")
        expect(content).to_contain_text("上一次文件变更")
        expect(content).to_contain_text("verified two")
        content.locator("summary").filter(has_text="通过 · node check").first.click()
        page.locator("#delivery-dialog").screenshot(path=out / "report.png")
        assert calc.read_bytes() == fixed and not errors and len(requests) == 4, errors
        report["checks"].append("saved command approved separately, output verified, earlier changes retained")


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
