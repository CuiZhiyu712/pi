"""Exercise the offline Java test harness and the built Web UI in an isolated Windows directory."""
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
import zipfile
from contextlib import contextmanager
from pathlib import Path
from urllib.request import Request, ProxyHandler, build_opener

from playwright.sync_api import expect, sync_playwright

revision = "b4593c8"
server = Path("packages/personal-web/dist/server.js").resolve(strict=True)
out = Path(tempfile.mkdtemp(prefix="deerflow-result-"))
print(out)
http = build_opener(ProxyHandler({}))


def api(base, route, body=None):
    request = Request(base + "/api/" + route, data=json.dumps(body).encode() if body is not None else None,
                      headers={"Content-Type": "application/json"})
    with http.open(request, timeout=15) as response:
        return json.load(response)


@contextmanager
def launch(command, cwd, env, log):
    with log.open("wb") as stream:
        proc = subprocess.Popen(command, cwd=cwd, env=env, stdout=stream, stderr=subprocess.STDOUT)
        try:
            yield proc
        finally:
            if proc.poll() is None:
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], check=True,
                               stdout=subprocess.DEVNULL)
                proc.wait(timeout=15)


def java_run(base, fixture):
    repo = api(base, "repositories/import", {"source": str(fixture)})
    assert repo["status"] == "READY"
    session = api(base, "sessions", {"title": "Offline fixture"})
    run = api(base, "engineering-runs", dict(sessionId=session["id"], repositoryId=repo["repositoryId"],
              request="Implement App.value() so it returns 4.", mode="INTERACTIVE"))
    path = "engineering-runs/" + run["runId"]
    stages = [("SPEC_REVIEW", "approve-spec"), ("PLAN_REVIEW", "approve-plan"),
              ("REVIEWING", "approve-review"), ("COMPLETED", None)]
    for stage, action in stages:
        deadline = time.monotonic() + 240
        while time.monotonic() < deadline:
            state = api(base, path + "/workbench")
            assert state["repositoryId"] == repo["repositoryId"]
            if state["stage"] == stage and (not action or action in state["allowedActions"]):
                break
            assert state["status"] not in ("FAILED", "CANCELLED", "BUDGET_EXCEEDED"), state["stage"]
            time.sleep(0.5)
        else:
            raise TimeoutError(stage)
        print(stage)
        if action:
            api(base, path + "/" + action, {})
    assert state["status"] == "COMPLETED"
    verification = api(base, path + "/verification")
    assert any(v["attempt"] == 1 and v["classification"] == "TEST_FAILURE" for v in verification)
    assert any(v["attempt"] == 2 and v["phase"] == "FULL_VERIFY" and v["exitCode"] == 0 for v in verification)
    repairs = api(base, path + "/repairs")
    assert len(repairs) == 1 and repairs[0]["outcome"] == "APPLIED_AND_VERIFIED"
    return run["runId"], verification


def check_web(root, base, run_id, verification):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "ComSpec", "TEMP", "TMP", "WINDIR") if k in os.environ}
    env.update(dict.fromkeys(("USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA"), str(root)))
    env.update(PI_OFFLINE="1", PERSONAL_AGENT_DEERFLOW_URL=base)
    work = root / "work"
    work.mkdir()
    command = ["node", str(server), "--port", str(port), "--cwd", str(work), "--agent-dir", str(root / "profile")]
    with launch(command, work, env, root / "node.log") as proc, sync_playwright() as p:
        for _ in range(300):
            assert proc.poll() is None, "Web startup failed"
            try:
                assert Path(api(url, "state")["workspace"]["path"]) == work
                break
            except OSError:
                time.sleep(0.1)
        else:
            raise TimeoutError("Web startup")
        browser = p.chromium.launch(channel="chrome", args=["--disable-background-networking"])
        page = browser.new_page(viewport={"width": 1440, "height": 1600})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(url)
        page.locator("#connection.connected").wait_for()
        page.click('[data-page="studio"]')
        page.click("#studio-chain-jump")
        page.click("#studio-deerflow-heading")
        page.click("#studio-deerflow-load")
        expect(page.locator("#studio-deerflow-run")).to_have_value(run_id)
        with page.expect_response(url + "/api/studio/deerflow?id=" + run_id) as response:
            page.click("#studio-deerflow-view")
        detail = response.value.json()
        assert response.value.ok, detail.get("error")
        assert detail["runId"] == run_id and detail["status"] == "COMPLETED"
        assert detail["verification"] == [{k: v[k] for k in detail["verification"][0]} for v in verification]
        assert detail["patchInfo"]["reason"] is None
        assert "return 2;" in detail["patch"] and "return 4;" in detail["patch"]
        expect(page.locator("#studio-deerflow-patch")).to_contain_text("return 4;")
        assert not errors
        page.locator("#studio-deerflow-panel").screenshot(path=out / "evidence.png")
        browser.close()
        result = dict(revision=revision, status=detail["status"], verification=detail["verification"],
                      repairs=1, patch=detail["patchInfo"], original=2, final=4, browserErrors=errors)
        (out / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
        print(result)


with tempfile.TemporaryDirectory(prefix="df-") as temp:
    root = Path(temp).resolve()
    source = root / "java"
    archive = root / "source.zip"
    subprocess.run(["git", "-C", sys.argv[1], "archive", "--format=zip", "-o", str(archive), revision], check=True)
    with zipfile.ZipFile(archive) as z:
        z.extractall(source)
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "ComSpec", "WINDIR", "USERPROFILE", "JAVA_HOME",
           "APPDATA", "LOCALAPPDATA", "PATHEXT", "MAVEN_USER_HOME") if k in os.environ}
    env.update(TEMP=temp, TMP=temp, JAVA_TOOL_OPTIONS=f'-Djava.io.tmpdir="{root}"')
    log = root / "java.log"
    cmd = ["pwsh", "-NoProfile", "-File", "scripts/flagship-demo.ps1"]
    with launch(cmd, source, env, log) as java:
        for _ in range(600):
            output = log.read_text(encoding="utf-8", errors="replace")
            ready = re.search(r"BROWSER_SMOKE_READY (http://127\.0\.0\.1:\d+)", output)
            fixture_line = re.search(r"BROWSER_SMOKE_SOURCE=(.+)", output)
            if ready and fixture_line:
                break
            if java.poll() is not None:
                raise RuntimeError(output[-2000:])
            time.sleep(0.25)
        else:
            raise TimeoutError(output[-1500:])
        fixture = Path(fixture_line[1].strip()).resolve(strict=True)
        assert fixture.is_relative_to(root) and fixture.name == "fixture"
        print("Offline harness ready")
        check_web(root, ready[1], *java_run(ready[1], fixture))
