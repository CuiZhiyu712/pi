"""Public browser smoke test with disposable accounts and optional paid model requests."""
import io
import json
import secrets
import subprocess
import sys
import tempfile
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
    page = browser.new_context().new_page()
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


def capture(page, label):
    for size, width, height in (("desktop",1440,900),("mobile",390,844)):
        page.set_viewport_size({"width":width,"height":height})
        page.wait_for_timeout(420)
        page.screenshot(path=str(Path(tempfile.gettempdir()) / f"pa-{label}-{size}.png"))
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (label, size)
    page.set_viewport_size({"width":1440,"height":900})
    page.wait_for_timeout(350)


def verify_data(a, b, url):
    a.goto(url+"datasets")
    workbook = subprocess.check_output([*ssh, """python3 -c 'from openpyxl import Workbook;import sys;w=Workbook();w.active.append(["name","note"]);w.active.append(["demo"]);w.save(sys.stdout.buffer)'"""])
    rows = [{"项目":name,"内部备注":"omit_this"} for name in ("流云","夜航","松林")]
    for version, (filename, content) in enumerate([
        ("projects.xlsx", workbook), ("projects.csv", b"name,note\ndemo,example"),
        ("projects.json", json.dumps(rows).encode())
    ], 1):
        a.locator(".title [data-open=importer]").click()
        a.fill("#importer [name=name]", "项目清单")
        a.set_input_files("#importer [name=file]", {"name":filename,"mimeType":"application/octet-stream","buffer":content})
        a.get_by_text("确认导入").click()
        a.wait_for_selector("#versions",timeout=9000)
        assert a.locator("#versions option").count() == version
        assert not a.locator(".grant [value=revoke]").count()
        if version == 1:
            assert "—" in a.inner_text("#records")
            a.locator(".grant button").first.click()
            a.wait_for_selector(".grant [value=revoke]")
    current = a.url
    assert b.evaluate("async url=>(await fetch(url)).status",current) == 404
    flow = a.locator('#batch option[value^="flow/"]').first.get_attribute("value")
    attempt = """async target=>(await fetch(document.querySelector('#batch').action,
        {method:'POST',body:new URLSearchParams({target,row:'0',field:'0',task:'test'})})).status"""
    assert a.evaluate(attempt, flow) == 403
    for _ in range(2):
        a.locator(".grant button[value=grant]").first.click()
        a.wait_for_load_state()
    agent = a.locator('#batch option[value^="agent/"]').first.get_attribute("value")
    a.fill("#keyword","流云")
    assert a.locator("#records tr").count() == 1
    a.click("#resetFilter")
    for target, count in [(agent,2),(flow,1)]:
        for i in range(count):
            a.locator("#records input").nth(i).check()
        a.select_option("#batch [name=target]",target)
        a.locator(".mapping [name=field]").first.check()
        a.fill("[name=alias0]","项目名称")
        a.fill("#batch [name=task]","请从资料中提取流云任务编号，只给出编号。")
        if target == agent:
            a.evaluate("window.scrollTo(0,0)")
            capture(a,"datasets")
        a.once("dialog",lambda d:d.accept())
        a.click("#execute")
        a.wait_for_selector(".task",timeout=10000)
        for _ in range(50):
            if not a.locator(".task .queued,.task .running").count():
                break
            time.sleep(2)
            a.reload()
        assert a.locator(".task .done").count() == (2 if target == agent else 3),a.inner_text("#tasks")
        if target == agent:
            a.locator(".task a").first.click()
            assert "项目名称" in a.inner_text("body") and "omit_this" not in a.inner_text("body")
            a.goto(current)
    a.locator(".grant button[value=revoke]").first.click()
    a.wait_for_selector(".grant button[value=grant]")
    assert a.evaluate(attempt,agent) == 403
    assert a.evaluate(attempt,flow) == 403
    print("Dataset imports, versions, isolation, selection, agent and workflow batches, revocation OK")


def verify_evaluations(a,b,url):
    a.goto(url+"agents")
    a.fill(".agentform [name=name]","工单分流")
    a.fill(".agentform [name=instruction]","只回复咨询两个字，不要标点。")
    a.select_option(".agentform [name=mode]","chat")
    a.get_by_text("创建智能体",exact=True).click()
    a.locator("article").first.get_by_text("编辑",exact=True).click()
    a.locator("article").first.locator("[name=instruction]").fill("只回复物流两个字，不要标点。")
    a.get_by_text("保存新版本").click()
    a.goto(url+"flows")
    a.fill("#builder [name=name]","分流验证")
    a.locator(".source").first.click()
    a.locator(".source").first.click()
    a.get_by_text("保存工作流",exact=True).click()
    a.wait_for_selector("#run")
    a.goto(url+"datasets")
    a.locator(".title [data-open=importer]").click()
    a.fill("#importer [name=name]","售后工单")
    content = "工单内容,标准分类,内部备注\n请帮我查快递,物流,omit_this".encode()
    a.set_input_files("#importer [name=file]",dict(name="cases.csv",mimeType="text/csv",buffer=content))
    a.get_by_text("确认导入").click()
    for _ in range(2):
        a.locator(".grant [value=grant]").first.click()
        a.wait_for_load_state()
    data = a.url
    a.get_by_text("评测中心",exact=True).click()
    a.click("[data-open=setup]")
    targets = a.locator("#launch [name=target]")
    targets.first.select_option(index=1)
    flow = targets.last.locator('option[value^="flow/"]').first.get_attribute("value")
    targets.last.select_option(flow)
    attempt = """async () => (await fetch(document.querySelector('#launch').action,
        {method:'POST',body:new FormData(document.querySelector('#launch'))})).status"""
    a.select_option("[name=reference]","0")
    assert a.evaluate(attempt) == 400
    a.select_option("[name=reference]","1")
    judge = "--judge" in sys.argv
    if judge:
        a.select_option("[name=grading]","judge_v1")
        assert "标准答案" in a.inner_text("#grading-note")
    confirmations = []
    def confirm(dialog):
        confirmations.append(dialog.message)
        dialog.accept()
    a.once("dialog",confirm)
    a.click("#evaluate")
    assert ("5 次" if judge else "3 次") in confirmations[0]
    a.wait_for_selector(".score",timeout=10000)
    assert b.evaluate("async u=>(await fetch(u)).status",a.url) == 404
    for _ in range(40):
        if "等待结果" not in a.inner_text("main"):
            break
        time.sleep(2)
        a.reload()
    export = a.url+"/export"
    assert b.evaluate("async u=>(await fetch(u)).status",export)==404
    result = a.evaluate("async u=>(await fetch(u)).json()",export)
    assert [s["kind"] for s in result["scores"]]==["agent","flow"]
    assert [s["calls"] for s in result["scores"]]==[1,2]
    assert all(s["ms"]>0 and s["tokens"]>0 for s in result["scores"])
    items = result["cases"]["1"]["results"]
    assert items[1]["answer"] == items[1]["outputs"][0]["answer"]
    if judge:
        assert result["grading"]=="judge_v1" and not result["pending"]
        assert all(s["graded"]==1 and s["judge_calls"]==1 and s["judge_tokens"]>0 for s in result["scores"])
        for item in items:
            passed = all(item["verdict"][key]>=4 for key in ("准确性","完整性","相关性"))
            assert passed == (item["label"]=="通过")
        assert a.locator(".reply .rubric").count()==2
    else:
        assert all((item["answer"].strip()=="物流")== (item["label"]=="通过") for item in items)
    capture(a,"judge" if judge else "evaluation-flow")
    a.check("#miss")
    assert a.locator("article:visible").count()==int(result["cases"]["1"]["miss"])
    report_url = a.url
    a.locator(".reply a").first.click()
    assert "omit_this" not in a.inner_text("main")
    assert result["cases"]["1"]["prompt"]=="请帮我查快递"
    a.goto(report_url)
    a.click("[data-open=setup]")
    targets.first.select_option(index=1)
    targets.last.select_option(flow)
    other = a.context.new_page()
    other.goto(data)
    other.locator(".grant [value=revoke]").first.click()
    other.wait_for_selector(".grant [value=grant]")
    assert a.evaluate(attempt)==403
    print("Evaluation comparison, hidden labels, scope, revoked access and input validation OK")


def run(browser):
    a, b = [open_space(browser,n) for n in names]
    url = a.url
    if "--evaluations" in sys.argv:
        return verify_evaluations(a,b,url)
    capture(a, "chat")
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
    doc.add_paragraph("访客车辆可在地下二层免费停放两小时。")
    doc.save(word)
    time.sleep(3)
    upload(a, "notes.docx", word.getvalue())
    removal = a.locator('form[action$="/delete"]').first.get_attribute("action")
    assert b.evaluate("async path=>(await fetch(path,{method:'POST'})).status", removal) == 404
    assert b.evaluate("async path=>(await fetch(path,{method:'POST',body:new URLSearchParams({instruction:'test'})})).status",
                      url+"settings") == 404
    assert "notes.docx" not in b.content()
    print("PDF, DOCX, member isolation and restricted access OK")
    for _ in range(8):
        if a.content().count("语义索引 1/1") == 2:
            break
        time.sleep(1)
        a.reload()
    assert a.content().count("语义索引 1/1") == 2
    for page in (a, b):
        page.locator("details").filter(has=page.locator("[name=file]")).locator("summary").click()
        page.fill("[name=search]", "来宾把车放哪儿")
        page.get_by_text("检索片段").click()
    assert "地下二层" in a.locator("article").first.inner_text()
    assert "语义与关键词" in a.locator("article").first.inner_text()
    assert "地下二层" not in b.content()
    print("Private semantic search and isolation OK")
    a.goto(url+"data")
    capture(a,"data")
    a.locator("#filter").fill("notes")
    assert a.locator(".preview:visible").count() == 1
    a.locator(".preview:visible").click()
    a.wait_for_selector("#preview[open]")
    assert "HL273" in a.locator("#preview").inner_text()
    a.keyboard.press("Escape")
    assert b.evaluate("async path=>(await fetch(path)).status", a.locator(".preview").first.get_attribute("data-url")) == 404
    a.get_by_text("智能体管理",exact=True).click()
    assert b.evaluate("async path=>(await fetch(path)).status", a.url) == 404
    a.fill(".agentform [name=name]", "资料助手")
    a.fill(".agentform [name=instruction]", "按问题要求简洁回答。")
    a.select_option(".agentform [name=mode]", "private")
    a.get_by_text("创建智能体", exact=True).click()
    a.get_by_text("复制", exact=True).click()
    a.get_by_text("创建副本", exact=True).click()
    a.locator("article").nth(1).wait_for(timeout=12000)
    assert a.locator("article").count() == 2
    a.locator("article").last.get_by_text("发起对话").click()
    assert a.input_value("[name=mode]") == "private"
    aid = a.input_value("#agent")
    assert b.evaluate("""async agent=>(await fetch('send',{method:'POST',body:new URLSearchParams({
        agent,version:'1',question:'test',mode:'chat'})})).status""", aid) == 404
    print("Create, copy, default source and agent isolation OK")
    start = a.url
    a.goto(url+"flows")
    a.fill("#builder [name=name]", "资料提取与复核")
    a.locator(".source").last.click()
    a.locator(".source").first.click()
    a.locator("[data-up]").last.click()
    assert "副本" in a.locator("#nodes strong").first.inner_text()
    if "--graph" in sys.argv:
        a.locator(".source").first.click()
        nodes = a.locator("#nodes .node")
        nodes.first.locator(".out").click()
        nodes.last.locator(".in").click()
        nodes.nth(1).locator("summary").click()
        nodes.nth(1).locator(".approval").check()
        nodes.nth(1).locator("summary").click()
        nodes.last.locator("summary").click()
        nodes.last.locator(".op").select_option("excludes")
        nodes.last.locator(".term").fill("HL273")
        assert nodes.last.locator(".parents input:checked").count() == 2
    a.get_by_text("保存工作流",exact=True).click()
    a.wait_for_selector("#run")
    assert b.evaluate("async path=>(await fetch(path)).status", a.url) == 404
    capture(a,"graph" if "--graph" in sys.argv else "flow")
    if "--flow" in sys.argv:
        a.fill("[name=prompt]","请提取流云任务编号，只给出编号。")
        a.get_by_text("运行工作流",exact=True).click()
        if "--graph" in sys.argv:
            a.wait_for_selector(".review", timeout=130000)
            review = a.locator(".review").first
            path = review.get_attribute("action")
            attempt = """async path=>(await fetch(path,{method:'POST',
                body:new URLSearchParams({decision:'approve',index:'1'})})).status"""
            assert b.evaluate(attempt, path) == 404
            assert a.locator(".run article").count() == 1
            review.locator("[value=approve]").click()
            assert a.evaluate(attempt, path) == 409
        a.wait_for_selector(".run .done",timeout=130000)
        assert a.locator(".run article").count() == 2
        assert "HL273" in a.locator(".run article").last.inner_text()
        if "--graph" in sys.argv:
            assert "已跳过" in a.locator(".run").first.inner_text()
            a.locator("#nodes .node").first.locator("summary").click()
            a.locator(".approval").first.check()
            a.get_by_text("保存工作流",exact=True).click()
            a.fill("[name=prompt]","测试拒绝")
            a.get_by_text("运行工作流",exact=True).click()
            a.wait_for_selector(".review",timeout=15000)
            a.locator(".review [value=reject]").click()
            a.wait_for_selector(".run .rejected",timeout=10000)
            assert a.locator(".run").first.locator("article").count() == 0
            print("Graph approval, isolation, stale decision, branching and rejection OK")
    print("Workflow reorder, persistence and isolation OK")
    if "--datasets" in sys.argv:
        verify_data(a,b,url)
    a.goto(start)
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
            a.get_by_role("button", name="发送",exact=True).click()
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
