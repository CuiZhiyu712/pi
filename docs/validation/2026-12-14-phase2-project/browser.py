"""Run from the repo root after building personal-web. Uses only temporary profiles and a loopback provider."""
from contextlib import contextmanager
from hashlib import sha256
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
out = Path(tempfile.mkdtemp(prefix="project-evidence-"))
print(out, flush=True)
report = {"assets": {}, "posts": [], "checks": []}
requests = []
errors = []
rule = "Project A convention 4217"
checks = ["echo unexpected > unexpected.txt", "node --version"]


class FakeModel(BaseHTTPRequestHandler):
    def do_POST(self):
        requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(
            b'data: {"id":"fake","choices":[{"index":0,"delta":{"role":"assistant","content":"local answer"},"finish_reason":null}]}\n\n'
            b'data: {"id":"fake","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        )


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


def save(page, status):
    print("Save", status, flush=True)
    with page.expect_response(lambda r: r.url.endswith("/api/project") and r.request.method == "POST") as result:
        page.click("#project-save")
    assert result.value.status == status, result.value.text()
    if status == 200:
        return result.value.json()


def run():
    a, b = root / "A" / "repo", root / "B" / "repo"
    a.mkdir(parents=True)
    b.mkdir(parents=True)
    with host(a) as (context, url):
        page, initial = settings(context, url)
        other, stale = settings(context, url)
        assert initial == stale and initial["revision"] == "0" and Path(initial["workspace"]) == a
        other.fill("#project-conventions", "keep this draft")
        original = page.input_value("#model-select")
        target = "second" if original == "smoke/first" else "first"
        page.select_option("#project-model", "smoke/" + target)
        page.fill("#project-conventions", rule)
        page.fill("#project-checks", "\n".join(checks))
        saved = save(page, 200)
        assert saved["revision"] != "0" and saved["model"] == {"provider": "smoke", "id": target}
        assert saved["checks"] == checks and saved["conventions"] == rule
        assert page.input_value("#model-select") == original and not requests
        save(other, 409)
        expect(other.locator("#project-error")).to_be_visible()
        expect(other.locator("#project-conventions")).to_have_value("keep this draft")
        assert other.request.get(url + "/api/project").json() == saved
        print("Conflict checked", flush=True)
        other.set_viewport_size({"width": 390, "height": 844})
        other.locator("#project-error").scroll_into_view_if_needed()
        assert other.evaluate("document.documentElement.scrollWidth <= innerWidth")
        other.screenshot(path=out / "conflict.png", mask=[other.locator("#project-workspace")], timeout=10000)
        report["checks"].append("409 retains draft and saved record, 390px viewport without horizontal overflow")
        other.click("#project-reload")
        expect(other.locator("#project-conventions")).to_have_value(rule)
        page.click("#new-session")
        print("New session", flush=True)
        expect(page.locator("#model-select")).to_have_value("smoke/" + target)
        page.fill("#prompt", "isolated smoke")
        page.click("#send-button")
        page.locator("#transcript").get_by_text("local answer").wait_for()
        assert len(requests) == 1 and requests[0]["model"] == target
        messages = requests[0]["messages"]
        assert any(m["role"] in ("system", "developer") and rule in str(m["content"]) for m in messages)
        assert all(command not in str(messages) for command in checks)
        report["checks"].append("new session uses saved model and conventions, checks omitted from model input")
    with host(b) as (context, url):
        page, fresh = settings(context, url)
        assert Path(fresh["workspace"]) == b and fresh["revision"] == "0"
        assert fresh["conventions"] == "" and fresh["checks"] == [] and fresh["model"] is None
        page.fill("#project-conventions", "B only")
        assert save(page, 200)["conventions"] == "B only"
    with host(a) as (context, url):
        page, restored = settings(context, url)
        assert restored == saved
        expect(page.locator("#project-checks")).to_have_value("\n".join(checks))
        expect(page.locator("#project-model")).to_have_value("smoke/" + target)
        expect(page.locator("#project-conventions")).to_have_value(rule)
        report["checks"].append("A, B, A restart retains separate records for same-named workspaces")
    assert not errors and len(requests) == 1, errors
    assert not list(a.iterdir()) and not list(b.iterdir())
    files = list((profile / "projects").glob("*.json"))
    assert len(files) == 2
    assert all("local-placeholder" not in f.read_text(encoding="utf-8") for f in files)
    report["checks"].append("two project files, provider credential absent from both")
    report["checks"].append("workspaces empty, no marker created, one explicit loopback model request")


with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), FakeModel) as fake:
    root = Path(temp)
    profile = root / "profile"
    profile.mkdir()
    provider = {"baseUrl": f"http://127.0.0.1:{fake.server_port}/v1", "api": "openai-completions",
                "apiKey": "local-placeholder", "models": [{"id": "first"}, {"id": "second"}]}
    (profile / "models.json").write_text(json.dumps({"providers": {"smoke": provider}}))
    Thread(target=fake.serve_forever, daemon=True).start()
    try:
        for asset in ("server.js", "service.js", "project-store.js", "public/client.js", "public/index.html", "public/styles.css"):
            report["assets"][asset] = sha256((dist / asset).read_bytes()).hexdigest()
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
