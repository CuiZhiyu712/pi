"""Public browser smoke test with disposable accounts and optional paid model requests."""
import io
import secrets
import subprocess
import sys
import time
from pathlib import Path

from docx import Document
from playwright.sync_api import sync_playwright
from reportlab.pdfgen.canvas import Canvas

base = "https://49.234.14.236"
ssh = ["ssh", "-i", str(Path.home()/".ssh/agent_server"), "-o", "BatchMode=yes", "ubuntu@49.234.14.236"]
names = ["smoke_" + secrets.token_hex(8) for _ in range(2)]
password = secrets.token_hex(20)


def sql(query):
    subprocess.run([*ssh, "sudo -u postgres psql -v ON_ERROR_STOP=1 personal_agent"], input=query, text=True, check=True)


def open_space(browser, name):
    page = browser.new_page()
    page.goto(base+"/account/")
    page.fill("[name=name]", name)
    page.fill("[name=password]", password)
    page.get_by_text("登录", exact=True).click()
    page.get_by_text("私人工作台", exact=True).click(timeout=8000)
    page.fill("[name=name]", "演示")
    page.get_by_text("创建空间", exact=True).click()
    page.wait_for_selector("[name=question]",timeout=6000)
    return page


def upload(page, filename, data):
    page.locator("details").filter(has=page.locator("[name=file]")).locator("summary").click()
    page.set_input_files("[name=file]", {"name": filename,"mimeType":"application/octet-stream","buffer":data})
    page.get_by_text("上传并建立索引").click()
    page.wait_for_load_state()
    assert filename in page.content(), page.locator("body").inner_text()


def run(browser):
    a, b = [open_space(browser,n) for n in names]
    url = a.url
    assert b.url != url
    assert b.goto(url).status == 404
    assert b.goto(base+"/api/state").status == 403
    assert b.goto(base+"/account/spaces/").status == 200
    pdf = io.BytesIO()
    canvas = Canvas(pdf)
    canvas.drawString(50, 720, "Project nightbird serial number: PL357.")
    canvas.save()
    upload(a, "reference.pdf", pdf.getvalue())
    word = io.BytesIO()
    doc = Document()
    doc.add_paragraph("测试专用，流云任务编号为 HL273。")
    doc.save(word)
    time.sleep(3)
    upload(a, "notes.docx", word.getvalue())
    removal = a.locator('form[action$="/delete"]').first.get_attribute("action")
    assert b.evaluate("async path=>(await fetch(path,{method:'POST'})).status", removal) == 404
    assert b.evaluate("async path=>(await fetch(path,{method:'POST',body:new URLSearchParams({instruction:'test'})})).status",
                      url+"settings") == 404
    assert "notes.docx" not in b.content()
    print("PDF, DOCX, member isolation and restricted access OK")
    a.get_by_text("智能体管理",exact=True).click()
    assert b.evaluate("async path=>(await fetch(path)).status", a.url) == 404
    a.fill("main>details [name=name]", "资料助手")
    a.fill("main>details [name=instruction]", "按问题要求简洁回答。")
    a.select_option("main>details [name=mode]", "private")
    a.get_by_text("创建智能体", exact=True).click()
    a.get_by_text("复制", exact=True).click()
    a.get_by_text("创建副本", exact=True).click()
    assert a.locator("article").count() == 2
    a.locator("article").last.get_by_text("发起对话").click()
    assert a.input_value("[name=mode]") == "private"
    aid = a.input_value("#agent")
    assert b.evaluate("""async agent=>(await fetch('send',{method:'POST',body:new URLSearchParams({
        agent,version:'1',question:'test',mode:'chat'})})).status""", aid) == 404
    print("Create, copy, default source and agent isolation OK")
    if "--model" in sys.argv:
        for mode, question in [("private","流云任务编号是什么？只回答编号。"),("chat","请重复上一条答案，仅回答编号。")]:
            if mode == "chat":
                previous = a.url
                a.get_by_text("智能体管理",exact=True).click()
                card = a.locator("article").last
                card.get_by_text("编辑", exact=True).click()
                card.locator("[name=instruction]").fill("只回答 NEW_VERSION")
                card.get_by_text("保存新版本").click()
                assert "版本 2" in a.locator("article").last.inner_text()
                a.goto(previous)
                assert "资料助手 · v1" in a.locator("section .panel strong").inner_text()
            a.select_option("[name=mode]",mode)
            a.fill("[name=question]",question)
            a.get_by_text("发送",exact=True).click()
            a.wait_for_url("**/#latest")
            a.wait_for_selector("[name=question]", timeout=110000)
            assert "HL273" in a.locator("article").last.inner_text()
            assert b.evaluate("async path=>(await fetch(path)).status", a.url) == 404
        print("Private retrieval, follow-up and conversation isolation OK")


digest = subprocess.check_output([*ssh, """python3 -c 'import sys;from werkzeug.security import generate_password_hash as h;print(h(sys.stdin.read().strip()))'"""],input=password,text=True).strip()
sql("INSERT INTO portal_users(username,password_hash,role) VALUES "+",".join(
    f"('{n}','{digest}','member')" for n in names)+";")
try:
    with sync_playwright() as pw:
        run(pw.chromium.launch(channel="msedge"))
finally:
    sql(f"DELETE FROM portal_users WHERE username IN ('{names[0]}','{names[1]}');")
