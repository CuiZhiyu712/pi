import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";

type Entry = [string, string];
type Day = [string, number, number, number];
const mount = document.getElementById("commands");
const base = mount?.dataset.base ?? "";
const overview = document.getElementById("pulse");
const routes: Entry[] = Array.from(document.querySelectorAll<HTMLAnchorElement>(".rail nav a"), a => [a.innerText, a.pathname]);
const shortcuts: Entry[] = [["新对话",""],["创建智能体","agents"],["编排工作流","flows"],["导入数据","datasets"],["新建评测","evaluations#setup"]];

function Commands() {
 const dialog = useRef<HTMLDialogElement>(null);
 const [show,setShow]=useState(false);
 const [query,setQuery] = useState("");
 const [resources,setResources] = useState<Entry[]>([]);
 const [error,setError] = useState(false);
 useEffect(()=>{
   function open(e:KeyboardEvent) {
    if ((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="k") {
     e.preventDefault();
     setShow(true);
     dialog.current?.showModal();
    }
   }
   window.addEventListener("keydown",open);
   return ()=>window.removeEventListener("keydown",open);
 },[]);
 useEffect(()=>{
   setResources([]);setError(false);
   if (!query.trim()) return;
   const controller=new AbortController();
   const timer=setTimeout(async()=>{
    try {
     const response=await fetch(base+"find?q="+encodeURIComponent(query.trim()),{signal:controller.signal});
     if(!response.ok) throw Error();
     const data:{items:Entry[]}=await response.json();
     if (!controller.signal.aborted) setResources(data.items);
    } catch {if(!controller.signal.aborted)setError(true);}
   },180);
   return ()=>{clearTimeout(timer);controller.abort();};
 },[query]);
 const items=[...shortcuts,...routes].filter(([title])=>title.includes(query.trim())).concat(resources);
 return <div className="row commandbar">
 <button className="ghost" onClick={()=>{setShow(true);dialog.current?.showModal()}}>搜索空间 <kbd>Ctrl K</kbd></button>
 {createPortal(<dialog ref={dialog} className="palette" onClose={()=>setShow(false)}>
 <div className="row"><input aria-label="搜索资源" placeholder="搜索对话、资源或操作" maxLength={100} value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing)dialog.current?.querySelector("a")?.click();}}/>
 <button className="ghost" onClick={()=>dialog.current?.close()}>关闭</button></div>
 {show&&items.map(([label,path],i)=><a key={i} href={path.startsWith("/")?path:base+path}>{label}</a>)}
 {error?<p>搜索失败，请刷新后重试。</p>:!items.length&&<p>未找到匹配资源</p>}
 </dialog>,document.body)}
 </div>
}

function Activity(){
 const [days,setDays]=useState<Day[]>([]);
 const [alerts,setAlerts]=useState({waiting:0,failed:0,late:0});
 const [offline,setOffline]=useState(false);
 useEffect(()=>{
  const controller=new AbortController();
  async function refresh(){
   if(document.hidden)return;
   try{
    const response=await fetch(base+"activity",{signal:controller.signal});
    if(!response.ok)throw Error();
    const data=await response.json();
    setDays(data.days);setAlerts(data);setOffline(false);
   }catch{if(!controller.signal.aborted)setOffline(true);}
  }
  refresh();
  const timer=setInterval(refresh,30000);
  return ()=>{clearInterval(timer);controller.abort()};
 },[]);
 const max=Math.max(1,...days.map(d=>d[1]));
 return <>
 <div className="alerts" aria-live="polite">
 {alerts.waiting>0&&<a href={base+"runs?status=waiting"}>{alerts.waiting} 项待审批</a>}
 {alerts.failed>0&&<a href={base+"runs?status=failed"}>24 小时内 {alerts.failed} 项失败</a>}
 {alerts.late>0&&<a href={base+"runs"}>{alerts.late} 项已超过 15 分钟</a>}
 </div>
 {overview&&createPortal(<div className="panel pulse">
 <section><small>快速开始</small><div className="row">
 <a className="primary" href={base}>Chat 对话</a>
 {overview?.dataset.admin==="1"&&<a className="soft" href={base+"tools/conversation"}>Code 编程</a>}
 <a className="soft" href={base+"agents"}>Agent 开发</a>
 </div><a href={base+"runs"} aria-live="polite">{offline?"动态更新失败":days.length?"近七天 · "+days.reduce((n,d)=>n+d[3],0)+" 项待处理 · "+days.reduce((n,d)=>n+d[2],0)+" 项失败":"加载中"} →</a></section>
 <div className="week" aria-label="每日任务数">{days.map(([day,n])=><small key={day}>{n}<i style={{height:Math.max(2,n*36/max)}}/>{day}</small>)}</div>
 </div>,overview)}
 </>
}
if(mount)createRoot(mount).render(<><Commands/><Activity/></>);
