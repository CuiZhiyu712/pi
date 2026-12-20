"""Exercise the public HTTPS gateway from Windows before rotating the initial password."""
from pathlib import Path
import secrets
import subprocess
from playwright.sync_api import sync_playwright

base = "https://49.234.14.236"
ssh = ["ssh", "-i", str(Path.home()/".ssh/agent_server"), "-o", "BatchMode=yes", "ubuntu@49.234.14.236"]
password = subprocess.check_output([*ssh, "sudo cat /etc/personal-agent/initial-admin"], text=True).strip()
name = "check_" + secrets.token_hex(6)
secret = secrets.token_hex(20)


def login(page, user, key):
    page.goto(base+"/account/")
    page.locator('[name=name]').fill(user)
    page.locator('[name=password]').fill(key)
    page.get_by_text("登录", exact=True).click()
    page.get_by_text("退出登录").wait_for(timeout=6000)


def post(page, path, params):
    return page.evaluate("""async ([path,data]) => (await fetch(path, {
        method:'POST',body:new URLSearchParams(data)})).status""", [path,params])


with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge")
    admin = browser.new_page()
    admin.on("pageerror", lambda e: print("page error",e.name))
    admin.on("response", lambda r: print(r.status, r.url.split("?")[0]) if r.status >= 400 else None)
    login(admin, "admin", password)
    print("admin login OK")
    assert post(admin, "/account/users", dict(name=name,role="reader",password=secret)) == 200
    reader = browser.new_page()
    login(reader, name, secret)
    assert reader.evaluate("async()=> (await fetch('/api/state')).status") == 403
    assert post(reader,"/account/users",dict(name=name,role="admin",password=secret)) == 403
    assert post(admin,"/account/docs",dict(title=name,body=name)) == 200
    reader.locator("[name=q]").fill(name)
    reader.get_by_text("搜索").click()
    reader.get_by_text(name, exact=True).first.wait_for(timeout=4000)
    assert post(admin,"/account/users",dict(name=name,role="disabled")) == 200
    assert reader.evaluate("async()=> (await fetch('/api/state')).status") == 401
    print("permissions, search, revocation OK")
    admin.goto(base+"/")
    admin.wait_for_timeout(2500)
    assert admin.evaluate("async()=> (await fetch('/api/state')).status") == 200
    print("Workbench",admin.title())
    assert post(admin,"/account/logout",{}) == 200
    assert admin.evaluate("async()=> (await fetch('/api/state')).status") == 401
    print("logout OK")
    browser.close()
    subprocess.run([*ssh, f"""sudo -u postgres psql -d personal_agent -c "DELETE FROM portal_users WHERE username='{name}'; DELETE FROM portal_docs WHERE title='{name}';" """], check=True)
