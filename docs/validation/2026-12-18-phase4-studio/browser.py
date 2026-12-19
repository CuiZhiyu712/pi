"""Exercise the built workbench with an isolated profile and no model credentials."""
import json
import os
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright

dist = Path("packages/personal-web/dist").resolve()
out = Path(tempfile.mkdtemp(prefix="studio-results-"))
print(out, flush=True)
report = {"posts": []}
errors = []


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
    with host(repo) as (context, url):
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
        draft = post("run")["trials"][0]
        assert draft["version"] is None and json.loads(draft["output"]) == {"severity": "P1"}
        post("publish")
        expect(page.locator("#studio-version")).to_have_value("1")
        page.fill("#studio-limit", "256")
        post("save")
        assert post("publish")["agents"][0]["activeVersion"] == 2
        expect(page.locator("#studio-version")).to_have_value("2")
        page.select_option("#studio-version", "1")
        post("activate")
        page.select_option("#studio-row", "1")
        saved = post("run")
        trial = saved["trials"][0]
        assert trial["version"] == 1 and trial["config"]["maxOutputChars"] == 512
        assert json.loads(trial["output"]) == {"severity": "P0"}
        expect(page.locator("#studio-results > details").first).to_contain_text("P0")
        page.locator("#studio-page").screenshot(path=out / "studio.png")
        report.update(draft=draft["output"], published=trial["output"], grants=trial["config"]["mapping"])
    posts = len(report["posts"])
    with host(repo) as (context, url):
        page = connect(context, url)
        with page.expect_response(url + "/api/studio") as response:
            page.click('[data-page="studio"]')
        restored = response.value.json()
        assert restored == saved and len(restored["trials"]) == 2
        assert restored["agents"][0]["activeVersion"] == 1
        expect(page.locator("#studio-name")).to_have_value("缺陷分级")
        expect(page.locator("#studio-results > details")).to_have_count(2)
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(500)
        assert page.locator("#studio-page").evaluate("el => el.scrollWidth <= el.clientWidth + 1")
        assert len(report["posts"]) == posts and not errors, errors
        report.update(activeVersion=1, trials=2, restored=True, replay=False, errors=errors)
    browser.close()

(out / "result.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print(report)
