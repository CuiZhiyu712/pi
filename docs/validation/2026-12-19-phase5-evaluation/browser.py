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
out = Path(tempfile.mkdtemp(prefix="batch-results-"))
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
        post("publish")

        def evaluate(version):
            expect(page.locator("#studio-batch-version")).to_have_value(str(version))
            result = post("evaluate")["reports"][0]
            assert result["version"] == version and result["summary"]["scored"] == 2
            expect(page.locator("#studio-report")).to_have_value(result["id"])
            return result

        first = evaluate(1)
        assert first["summary"]["correct"] == 2
        checks.first.uncheck()
        checks.nth(1).check()
        post("save")
        post("publish")
        second = evaluate(2)
        assert second["summary"]["correct"] == 1
        page.select_option("#studio-baseline", first["id"])
        expect(page.locator("#studio-batch-summary")).to_contain_text("退步 1 行")
        failure = page.locator("#studio-batch-items details").nth(1)
        failure.locator("summary").click()
        expect(failure).to_contain_text("P2")
        failure.locator("input").check()
        page.set_viewport_size({"width": 1440, "height": 1600})
        page.locator("#studio-batch").scroll_into_view_if_needed()
        page.locator("#studio-batch").screenshot(path=out / "comparison.png")
        regression = post("regression")["datasets"][0]
        assert regression["rows"] == [dataset["rows"][1]] and regression["fields"] == dataset["fields"]
        checks.first.check()
        post("save")
        post("publish")
        third = evaluate(3)
        assert third["summary"]["correct"] == 2
        page.select_option("#studio-baseline", second["id"])
        expect(page.locator("#studio-batch-summary")).to_contain_text("改进 1 行")
        report.update(summaries=[r["summary"] for r in (first, second, third)], regression=regression["rows"])
    posts = len(report["posts"])
    with host(repo) as (context, url):
        page = connect(context, url)
        with page.expect_response(url + "/api/studio") as response:
            page.click('[data-page="studio"]')
        restored = response.value.json()
        assert restored["reports"] == [third, second, first]
        assert restored["datasets"] == [regression, dataset]
        expect(page.locator("#studio-report option")).to_have_count(3)
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(500)
        assert page.locator("#studio-page").evaluate("el => el.scrollWidth <= el.clientWidth + 1")
        assert len(report["posts"]) == posts and not errors, errors
        report.update(restored=True, replay=False, errors=errors)
    browser.close()

(out / "result.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print(report)
