"""Browser check using short-lived accounts, synthetic predictions and read-only engineering views."""
import json
from pathlib import Path
import secrets
import subprocess
import tempfile
from playwright.sync_api import sync_playwright

host = "https://49.234.14.236"
ssh = ["ssh","-i",str(Path.home()/".ssh/agent_server"),"-o","BatchMode=yes","ubuntu@49.234.14.236"]
names = ["smoke_"+secrets.token_hex(10) for _ in range(2)]
password = secrets.token_hex(24)


def sql(statement):
    subprocess.run([*ssh,"sudo -u postgres psql -v ON_ERROR_STOP=1 personal_agent"],input=statement,text=True,check=True)


def login(browser,name):
    page = browser.new_context().new_page()
    page.set_default_timeout(10000)
    page.goto(host)
    page.fill("[name=name]",name)
    page.fill("[name=password]",password)
    page.get_by_text("登录",exact=True).click()
    page.fill(".onboarding [name=name]","售后实验室")
    page.click(".onboarding form button")
    page.wait_for_selector("#composer")
    return page


def capture(page,name):
    for width,height in [(1440,900),(390,844)]:
        page.set_viewport_size(dict(width=width,height=height))
        page.wait_for_timeout(500)
        page.screenshot(path=str(Path(tempfile.gettempdir())/f"pa-{name}-{width}.png"))
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth"),name
    page.set_viewport_size(dict(width=1440,height=900))


def guide(page,title):
    page.click("#module-guide")
    page.wait_for_selector("#handbook ol li")
    assert page.inner_text("#guide-heading")==title,(page.url,page.inner_text("#guide-heading"))
    assert page.locator("#handbook details").count()==2
    page.locator("#handbook summary").first.click()
    assert page.locator("#handbook details p").first.is_visible()
    assert page.evaluate("document.querySelector('#handbook').scrollWidth<=document.querySelector('#handbook').clientWidth")
    page.keyboard.press("Escape")


def check(browser):
    member,admin = [login(browser,name) for name in names]
    space,root = member.url,admin.url
    sid=int(space.rstrip("/").split("/")[-1])
    sql(f"INSERT INTO conversations(space_id,title) VALUES ({sid},'Order review'),({sid},'Invoice');")
    member.reload()
    member.wait_for_selector("#chat-history[open]")
    assert not member.locator(".rail .recent").count()
    member.fill("#history-search","invoice")
    assert member.locator(".history-items a:visible").count()==1
    member.click(".history-items a:visible")
    member.wait_for_selector(".history-items a[aria-current]")
    capture(member,"private-history")
    member.click("#close-history")
    member.reload()
    member.wait_for_selector("#open-history")
    assert not member.is_visible("#chat-history")
    member.click("#open-history")
    member.set_viewport_size(dict(width=390,height=844))
    member.click("#open-history")
    member.wait_for_selector("#chat-history:modal")
    member.keyboard.press("Escape")
    member.wait_for_selector("#chat-history",state="hidden")
    member.set_viewport_size(dict(width=1440,height=900))
    member.wait_for_selector("#chat-history[open]")
    print("History search, selection, saved collapse and mobile drawer OK")
    guide(member,"私人工作台")
    for path,title in (("overview","空间概览"),("runs","运行中心"),("agents","智能体管理"),
                       ("flows","工作流中心"),("catalog","数据中心"),("datasets","结构化数据集"),
                       ("data","私人资料库"),("evaluations","评测中心"),("classification","ML 分类评测"),
                       ("applications","应用发布"),("models","模型与工具"),("shares","资源共享")):
        assert member.goto(space+path).status==200
        assert not member.locator("#chat-history").count()
        guide(member,title)
    member.goto(host+"/account/")
    guide(member,"共享知识库")
    for path,title in (("plugins","工具注册与审批"),("exchange","资源关联"),("console","管理控制台")):
        assert admin.goto(root+path).status==200
        guide(admin,title)
    print("Member and admin guides OK")
    for path in [space+"console",space+"exchange",space+"tools/studio",host+"/engineering"]:
        assert member.evaluate("async p=>(await fetch(p)).status",path)==403
    assert admin.goto(space+"overview").status==404
    assert admin.goto(root+"console").status==200
    capture(admin,"console")
    assert admin.goto(root+"exchange").status==200
    admin.on("pageerror",lambda err:print("Script error",str(err)[:150]))
    admin.on("response",lambda r:print(r.status,r.url.split('?')[0]) if r.status>=400 or "/engineering" in r.url else None)
    before_style=[]
    def inspect_loading(route):
        before_style.append(admin.locator("#engine").is_hidden())
        route.continue_()
    admin.route("**/assets/engineering.css",inspect_loading)
    assert admin.goto(root+"tools/ml-data").status==200
    frame = admin.frame_locator("#engine")
    print(admin.evaluate("document.querySelector('#engine').contentDocument?.title"),frame.locator("#ml-title").count())
    frame.locator("#ml-title").wait_for(timeout=15000)
    assert before_style==[True]
    admin.unroute("**/assets/engineering.css",inspect_loading)
    assert admin.is_visible("#engine")
    print("Engineering iframe hidden until stylesheet loaded OK")
    for value,title in admin.locator("#tool option").evaluate_all("items=>items.map(x=>[x.value,x.textContent])"):
        if value!=admin.input_value("#tool"):
            admin.select_option("#tool",value)
            admin.wait_for_url("**/tools/"+value)
        frame.locator(".feature-rail").wait_for(state="attached",timeout=20000)
        frame.locator(".feature-rail").wait_for(state="hidden")
        guide(admin,title)
        if value=="conversation":
            frame.locator("#session-sidebar").wait_for()
            frame.locator("#history-toggle").click()
            frame.locator("#sidebar").wait_for(state="hidden")
            frame.locator("#history-toggle").click()
            admin.click("#top-theme")
            frame.locator("html[data-theme=dark]").wait_for()
            admin.click("#top-theme")
            frame.locator("html[data-theme=light]").wait_for()
        else:
            frame.locator("#sidebar").wait_for(state="hidden")
    admin.goto(root+"tools/ml-data")
    frame.locator("#ml-title").wait_for(timeout=15000)
    print("Engineering guides, rail, history and theme OK")
    capture(admin,"engineering")
    admin.select_option("#tool","agent-data")
    frame.locator("#platform-title").wait_for()
    print("Admin tools, workspace separation and access OK")
    member.goto(space+"datasets")
    member.click(".title [data-open=importer]")
    member.fill("#importer [name=name]","电商售后")
    member.set_input_files("#importer [name=file]",dict(name="tickets.csv",mimeType="text/csv",
        buffer="诉求,分类\n帮忙查快递,物流\n发票重开,发票\n换货,退换".encode()))
    member.get_by_text("确认导入").click()
    member.wait_for_selector("#versions")
    did = member.url.split("/")[-1]
    assert member.goto(space+"catalog").status==200
    capture(member,"catalog")
    member.locator(".catalog-link").first.click()
    member.get_by_text("ML 分类评测",exact=True).click()
    data = member.evaluate("async()=> (await fetch(document.querySelector('details[open] a').href)).json()")
    assert [r["sample_id"] for r in data]==[f"d{did}-r{i}" for i in range(1,4)]
    for row,label in zip(data,["物流","发票","物流"]):
        row["predicted_label"]=label
    member.set_input_files("details[open] [name=file]",dict(name="pred.json",mimeType="application/json",buffer=json.dumps(data).encode()))
    member.click("details[open] button")
    member.wait_for_selector(".matrix")
    report = member.evaluate("async()=> (await fetch(location.href+'/export')).json()")
    assert report["accuracy"]==2/3 and abs(report["macro"]-5/9)<1e-8
    assert admin.evaluate("async u=>(await fetch(u)).status",member.url+"/export")==404
    capture(member,"classification")
    member.check("#miss")
    assert member.locator("[data-miss]:visible").count()==1
    experiment=member.url.replace("/evaluations/","/experiments/")
    assert member.goto(experiment).status==200
    guide(member,"实验对比与复核")
    capture(member,"experiment")
    member.click("#row3 summary")
    member.fill("#row3 [name=reason]","物流标签错误")
    member.click("#row3 [value=fail]")
    member.wait_for_selector("#row3 >> text=物流标签错误")
    member.click("form[action$='/regression'] button")
    member.wait_for_selector("#records")
    assert "换货" in member.inner_text("#records")
    member.goto(host)
    member.wait_for_selector(".inventory")
    member.wait_for_selector(".week small")
    capture(member,"overview")
    member.click("#module-guide")
    member.wait_for_selector("#handbook ol li")
    capture(member,"guide")
    member.keyboard.press("Escape")
    member.keyboard.press("Control+k")
    member.fill(".palette input","电商售后")
    member.wait_for_selector(".palette a[href$='/datasets/"+did+"']")
    member.keyboard.press("Escape")
    member.click("#top-theme")
    member.wait_for_selector("html.night")
    capture(member,"night")
    member.click("#top-theme")
    for path in ("runs","models","applications","find","activity","studio/0"):
        assert admin.evaluate("async p=>(await fetch(p)).status",space+path)==404
    assert member.goto(space+"plugins").status==403
    assert admin.goto(root+"plugins").status==200
    assert admin.goto(root+"tools/conversation").status==200
    admin.frame_locator("#engine").locator("body").wait_for()
    assert member.goto(space+"agents").status==200
    member.click("a[href$='/agents/new']")
    member.wait_for_load_state()
    member.select_option(".preset","review")
    member.click(".save")
    member.wait_for_function("document.querySelector('output').textContent.length>0")
    member.click("[value=create]")
    member.wait_for_selector("article .launch")
    for path in ("runs","models","applications"):
        assert member.goto(space+path).status==200
        capture(member,path)
    member.check("[name=reviewed]")
    member.click("[value=publish]")
    member.wait_for_selector("[value=run]")
    capture(member,"published")
    member.click("[value=disable]")
    member.wait_for_selector("[value=run]",state="detached")
    print("Experiment review, regression set, search, permissions, draft and app publishing OK")
    print("ML template, metrics, report isolation, filtering and dashboard OK")
    member.goto(space+"shares")
    member.select_option("[name=resource]",f"dataset/{did}/1")
    member.fill("[name=recipient]",names[1])
    member.check("[name=confirmed]")
    member.click("[value=grant]")
    member.wait_for_selector("[value=revoke]")
    admin.goto(root+"shares")
    admin.wait_for_selector("[value=receive]")
    grant = admin.locator("[name=share]").first.input_value()
    admin.click("[value=receive]")
    admin.wait_for_selector("#records")
    assert "帮忙查快递" in admin.inner_text("#records")
    copy = admin.url
    assert copy!=space+"datasets/"+did
    member.click("[value=revoke]")
    member.wait_for_selector("[value=revoke]",state="detached")
    assert admin.evaluate("""async ([p,share])=>(await fetch(p,{method:'POST',
        body:new URLSearchParams({action:'receive',share})})).status""",[root+"shares",grant])==404
    assert admin.goto(copy).status==200
    assert admin.goto(space+"datasets/"+did).status==404
    print("Recipient import, revocation and private source isolation OK")


digest = subprocess.check_output([*ssh,"""python3 -c 'import sys;from werkzeug.security import generate_password_hash as h;print(h(sys.stdin.read().strip()))'"""],input=password,text=True).strip()
try:
    sql("INSERT INTO portal_users(username,password_hash,role) VALUES "+",".join(
        f"('{name}','{digest}','{role}')" for name,role in zip(names,["member","admin"]))+";")
    with sync_playwright() as pw:
        check(pw.chromium.launch(channel="msedge"))
finally:
    sql(f"DELETE FROM portal_users WHERE username IN ('{names[0]}','{names[1]}');")
