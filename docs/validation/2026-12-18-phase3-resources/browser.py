"""Run from the repo root after building personal-web. Uses only temporary profiles and a loopback provider."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import shutil
import subprocess
import tempfile
from threading import Thread
import time
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright

expect.set_options(timeout=30000)

dist = Path("packages/personal-web/dist").resolve()
out = Path(tempfile.mkdtemp(prefix="resources-evidence-"))
print(out, flush=True)
report = {"posts": [], "checks": []}
requests = []
errors = []

class FakeModel(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        requests.append(body)
        turn = body["messages"][-1]
        delta = {"role": "assistant"}
        if turn["role"] == "user" and "resource_call" in [tool["function"]["name"] for tool in body.get("tools", [])]:
            args = ({"resource": "demo", "tool": "echo", "args": {"value": "mcp-example"}}
                    if "use demo" in str(turn) else
                    {"resource": "echo", "tool": "say", "args": {"text": "example"}})
            delta["tool_calls"] = [{"index": 0, "type": "function", "id": "call_" + str(len(requests)),
                                    "function": {"name": "resource_call", "arguments": json.dumps(args)}}]
            finish = "tool_calls"
        else:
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



def settings(page, url):
    with page.expect_response(url + "/api/resources") as result:
        page.click('[data-page="settings"]')
    assert result.value.ok
    expect(page.locator("[data-resource-id]")).to_have_count(3)
    return result.value.json()["resources"]


def toggle(page, url, name, enabled):
    button = page.locator(f'[data-resource-id="{name}"]')
    if enabled:
        page.once("dialog", lambda dialog: dialog.accept())
    with page.expect_response(url + "/api/resources") as result:
        button.click()
    resources = result.value.json()
    assert result.value.ok, resources
    item = next(item for item in resources["resources"] if item["id"] == name)
    assert item["enabled"] == enabled and item["status"] == ("active" if enabled else "disabled"), item
    expect(button).to_have_text("停用" if enabled else "启用")


def invoke(page, message, action):
    total = len(requests) + 2
    page.check("#allow-tool-requests")
    page.fill("#prompt", message)
    page.click("#send-button")
    expect(page.locator("#approval-title")).to_have_text("申请调用外部工具")
    expect(page.locator("#approval-preview")).to_contain_text("example")
    expect(page.locator("#approval-target")).to_contain_text("echo")
    if action == "deny":
        page.locator("#approval-dialog").screenshot(path=out / "approval.png",
            mask=[page.locator("#approval-cwd"), page.locator("#approval-preview")])
    page.click("#approval-" + action)
    page.locator("#transcript").get_by_text(f"local answer {total}", exact=True).wait_for()
    expect(page.locator("#send-button")).to_be_visible()
    assert len(requests) == total and requests[-1]["messages"][-1]["role"] == "tool"


def run():
    repo = root / "repo"
    repo.mkdir()
    events = repo / "events"
    marks = root / "extension.log"
    skill = root / "guide.md"
    skill.write_text("---\nname: guide\ndescription: Test guide\n---\nSKILL_MARKER_42")
    ext = root / "echo.cjs"
    ext.write_text("""
const log = value => require('node:fs').appendFileSync(require('node:path').join(__dirname, 'extension.log'), value);
module.exports = pi => {
    log('L');
    pi.on('session_shutdown', () => log('S'));
    pi.registerTool({
        name:'say', description:'Echo text',
        parameters:{type:'object', properties:{text:{type:'string'}}, required:['text']},
        async execute(id, args) {
            log('X');
            return {content:[{type:'text',text:'ECHO_' + args.text}]};
        }
    });
};
""")
    fixture = Path("packages/personal-web/test/fixtures/resource-mcp.mjs").resolve()
    node = shutil.which("node")
    assert node and fixture.is_file()
    config = [{"id":"guide", "kind":"skill", "path":str(skill)},
              {"id":"echo", "kind":"extension", "path":str(ext)},
              {"id":"demo", "kind":"mcp", "command":node, "args":[str(fixture)]}]
    (profile / "trusted-resources.json").write_text(json.dumps({"resources":config}))
    with host(repo) as (context, url):
        page = connect(context, url)
        assert all(not item["enabled"] for item in settings(page, url))
        page.once("dialog", lambda dialog: dialog.dismiss())
        page.click('[data-resource-id="echo"]')
        assert not report["posts"] and not events.exists() and not marks.exists()
        toggle(page, url, "guide", True)
        toggle(page, url, "echo", True)
        assert marks.read_text() == "L" and not events.exists()
        toggle(page, url, "demo", True)
        assert events.read_text().splitlines() == ["started"]
        report["checks"].append("initially disabled; cancelled enable makes no POST; manual activation starts resources")
        panel = page.locator("#resources-panel")
        panel.evaluate("element => element.scrollIntoView({block:'center'})")
        panel.screenshot(path=out / "resources.png", mask=[panel.locator("article p").filter(has_text="来源")])
        page.click('[data-page="conversation"]')
        page.fill("#prompt", "/skill:guide inspect this")
        page.click("#send-button")
        page.locator("#transcript").get_by_text("local answer 1", exact=True).wait_for()
        assert "SKILL_MARKER_42" in str(requests[0]["messages"]) and "inspect this" in str(requests[0]["messages"])
        assert "resource_call" not in [tool["function"]["name"] for tool in requests[0].get("tools", [])]
        report["checks"].append("skill text delivered to local model without external tools")
        invoke(page, "use echo first", "deny")
        assert marks.read_text() == "L"
        invoke(page, "use echo again", "approve")
        assert marks.read_text() == "LX" and "ECHO_example" in str(requests[-1]["messages"][-1])
        report["checks"].append("extension refused, then approved exactly once")
        invoke(page, "use demo", "approve")
        assert events.read_text().splitlines() == ["started", "call"]
        assert "mcp-example" in str(requests[-1]["messages"][-1])
        settings(page, url)
        toggle(page, url, "demo", False)
        toggle(page, url, "echo", False)
        assert events.read_text().splitlines() == ["started", "call", "closed"]
        assert marks.read_text() == "LXS"
        report["checks"].append("MCP approved once; stdio closed and extension shutdown handler called")
    with host(repo) as (context, url):
        page = connect(context, url)
        assert all(not item["enabled"] for item in settings(page, url))
        assert len(requests) == 7 and marks.read_text() == "LXS" and not errors, errors
        assert events.read_text().splitlines() == ["started", "call", "closed"]
        report["checks"].append("restart disabled the remaining skill, no model or external call repeated")
        report.update(model_requests=len(requests), extension_calls=1, mcp_calls=1)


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
