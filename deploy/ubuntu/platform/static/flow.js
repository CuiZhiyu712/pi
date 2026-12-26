const builder = document.querySelector('#builder');
const nodes = document.querySelector('#nodes');
const notice = document.querySelector('#notice');
const run = document.querySelector('#run button');
const start = document.querySelector('.graph .fixed');
const finish = document.querySelector('.graph .fixed:last-child');
const svg = document.querySelector('#edges');
const incoming = new WeakMap();
const list = () => Array.from(nodes.children);
let dirty = false;
let source = null;

function parents(node) {
  switch (node.querySelector('.routing').value) {
    case 'start': return [];
    case 'custom': return list().filter(other => incoming.get(node).has(other));
    default: return node.previousElementSibling ? [node.previousElementSibling] : [];
  }
}
function draw() {
  svg.replaceChildren();
  const box = svg.getBoundingClientRect();
  if (box.width && box.height) svg.setAttribute('viewBox', '0 0 '+box.width+' '+box.height);
  const items = list();
  const leaves = new Set(items);
  function path(a,b,lane) {
    const from = a.querySelector('.out').getBoundingClientRect();
    const to = b.querySelector('.port').getBoundingClientRect();
    const x = from.left + from.width/2 - box.left;
    const y = from.top + from.height/2 - box.top;
    const end = to.top + to.height/2 - box.top;
    const link = document.createElementNS('http://www.w3.org/2000/svg','path');
    const side = lane % 2 ? box.width - 3 - lane : 3 + lane;
    link.setAttribute('d', end > y && end-y < 60 ? 'M'+x+' '+y+'V'+end :
      'M'+x+' '+y+'v14H'+side+'V'+(end-14)+'H'+x+'V'+end);
    if (a === source || b === source) link.classList.add('highlight');
    svg.append(link);
  }
  items.forEach((node,i) => {
    const links = parents(node);
    if (!links.length && node.querySelector('.routing').value !== 'custom') path(start,node,i);
    for (const parent of links) {
      leaves.delete(parent);
      path(parent,node,i);
    }
  });
  for (const leaf of leaves) path(leaf,finish,items.indexOf(leaf));
}
function refresh() {
  const items = list();
  for (const [i,node] of items.entries()) {
    const custom = node.querySelector('.routing').value === 'custom';
    const holder = node.querySelector('.parents');
    holder.replaceChildren();
    if (custom) items.forEach((other,j) => {
      if (other === node) return;
      const label = document.createElement('label');
      label.className = 'check';
      const choice = document.createElement('input');
      choice.type = 'checkbox';
      choice.checked = incoming.get(node).has(other);
      choice.onchange = () => {
        const links = incoming.get(node);
        if (choice.checked) links.add(other); else links.delete(other);
        changed();
      };
      label.append(choice, (j+1)+'. '+other.querySelector('strong').textContent);
      holder.append(label);
    });
    const op = node.querySelector('.op').value;
    const term = node.querySelector('.term');
    term.hidden = op === 'always';
    term.required = !term.hidden;
    const links = parents(node).map(p => items.indexOf(p)+1);
    const tags = ['输入 '+(links.join(' + ') || (custom ? '未连接' : '任务'))];
    const kind = node.querySelector('.kind').value;
    node.querySelector('.repeat').disabled = kind !== 'agent';
    if (kind !== 'agent') tags.push(node.querySelector('.kind').selectedOptions[0].textContent);
    node.querySelector('.stop').disabled=kind!=='agent' || node.querySelector('.repeat').value==='1';
    if (node.querySelector('.failure').value==='skip') tags.push('异常跳过');
    if (op !== 'always') tags.push(node.querySelector('.op').selectedOptions[0].textContent);
    if (node.querySelector('.approval').checked) tags.push('需审批');
    const repeat = node.querySelector('.repeat').value;
    if (repeat !== '1') tags.push(repeat+' 轮');
    node.querySelector('summary').textContent = '配置 '+(i+1)+' · '+tags.join(' · ');
  }
  draw();
}
function changed() {
  dirty = true;
  if (run) run.disabled = true;
  notice.textContent = '有未保存的更改，请先保存工作流';
  refresh();
}
function pick(node) {
  if (source) source.classList.remove('connecting');
  source = node;
  if (node) node.classList.add('connecting');
  notice.textContent = node ? '点击目标节点的输入圆点，按 Esc 取消' : '';
  draw();
}
function cyclic() {
  const pending = new Set(list());
  while (pending.size) {
    const ready = [...pending].find(n => parents(n).every(p => !pending.has(p)));
    if (!ready) return true;
    pending.delete(ready);
  }
  return false;
}
function connect(node) {
  if (!source || source === node) {
    notice.textContent = '请先点击其他节点的输出圆点';
    return;
  }
  const links = new Set(parents(node));
  if (source === start) links.clear();
  else if (links.has(source)) links.delete(source);
  else links.add(source);
  const routing = node.querySelector('.routing');
  const before = routing.value;
  const previous = incoming.get(node);
  routing.value = links.size ? 'custom' : 'start';
  incoming.set(node,links);
  pick(null);
  if (cyclic()) {
    routing.value = before;
    incoming.set(node,previous);
    notice.textContent = '这条连线会形成回路，已取消';
    refresh();
    return;
  }
  changed();
}
function addStep(name,key,mode,config={}) {
  if (nodes.children.length >= 6) {
    notice.textContent = '最多可添加 6 个节点';
    return;
  }
  const node = document.querySelector('#step').content.firstElementChild.cloneNode(true);
  incoming.set(node,new Set());
  node.querySelector('strong').textContent = name;
  node.querySelector('small').textContent = mode + ' · v' + key.split('/')[1];
  node.querySelector('[name=node]').value = key;
  node.querySelector('.kind').value = config.kind || 'agent';
  node.querySelector('.failure').value = config.failure || 'halt';
  node.querySelector('.stop').value = config.stop || '';
  node.querySelector('.mapping').value = config.mapping || '';
  node.querySelector('.op').value = config.op || 'always';
  node.querySelector('.term').value = config.term || '';
  node.querySelector('.term').oninvalid = () => { node.querySelector('details').open = true; };
  node.querySelector('.repeat').value = config.repeat || 1;
  node.querySelector('.approval').checked = Boolean(config.approval);
  node.querySelector('.routing').value = config.parents ? (config.parents.length ? 'custom' : 'start') : 'auto';
  node.querySelector('.out').onclick = () => pick(source === node ? null : node);
  node.querySelector('.in').onclick = () => connect(node);
  node.querySelector('details').ontoggle = event => { node.draggable = !event.target.open; draw(); };
  node.querySelector('[data-up]').onclick = () => {
    if (node.previousElementSibling) { nodes.insertBefore(node, node.previousElementSibling); changed(); }
  };
  node.querySelector('[data-down]').onclick = () => {
    if (node.nextElementSibling) { nodes.insertBefore(node.nextElementSibling, node); changed(); }
  };
  node.querySelector('[data-remove]').onclick = () => {
    pick(null);
    for (const other of list()) incoming.get(other).delete(node);
    node.remove();
    changed();
  };
  node.ondragstart = event => {
    event.dataTransfer.setData('text/plain',key);
    node.classList.add('dragging');
  };
  node.ondragend = () => node.classList.remove('dragging');
  node.ondragover = event => {
    event.preventDefault();
    const dragged = nodes.querySelector('.dragging');
    if (!dragged || dragged === node) return;
    const rect = node.getBoundingClientRect();
    nodes.insertBefore(dragged, event.clientY < rect.top + rect.height/2 ? node : node.nextElementSibling);
    changed();
  };
  nodes.append(node);
}
const saved = JSON.parse(document.querySelector('#saved-steps').textContent);
function loadSteps(steps) {
  nodes.replaceChildren();
  for (const step of steps) {
    addStep(step.name, step.agent + '/' + step.version, {chat:'普通对话',private:'私人资料',shared:'共享知识库'}[step.mode], step);
  }
  const initial = list();
  steps.forEach((step,i) => incoming.set(initial[i],new Set((step.parents || []).map(p => initial[p]))));
}
loadSteps(saved);
const exportFlow = document.querySelector('#exportFlow');
const nameInput = builder.querySelector('.flowname');
if (exportFlow) exportFlow.onclick = () => {
  const data = {schema:1, name:nameInput.defaultValue, steps:saved};
  const link = document.createElement('a');
  link.download = data.name+'.json';
  link.href = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)], {type:'application/json'}));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href),1000);
};
document.querySelector('#importFlow').onchange = async event => {
  const file = event.target.files[0];
  if (!file) return;
  event.target.value = '';
  try {
    if (file.size > 65536) throw Error();
    const data = JSON.parse(await file.text());
    if (data.schema !== 1 || typeof data.name !== 'string' || !Array.isArray(data.steps) ||
        !data.steps.length || data.steps.length > 6) throw Error();
    for (const step of data.steps) {
      if (!Number.isSafeInteger(step.agent) || !Number.isSafeInteger(step.version) ||
          typeof step.name !== 'string' || !['chat','private','shared'].includes(step.mode) ||
          ![undefined,'agent','merge','retrieve','supervisor'].includes(step.kind) ||
          ![undefined,'always','contains','excludes','equals','starts'].includes(step.op) ||
          ![undefined,'halt','skip'].includes(step.failure) || typeof (step.stop ?? '')!=='string' ||
          ![undefined,1,2,3].includes(step.repeat) || typeof (step.approval ?? false) !== 'boolean' ||
          typeof (step.mapping ?? '') !== 'string' || typeof (step.term ?? '') !== 'string' ||
          !Array.isArray(step.parents ?? []) ||
          (step.parents ?? []).some(p => !Number.isInteger(p) || p<0 || p>=data.steps.length)) throw Error();
    }
    if (!confirm('导入将替换当前画布，请先确认已保存修改。')) return;
    pick(null);
    loadSteps(data.steps);
    nameInput.value = data.name.slice(0,44)+' 副本';
    builder.querySelector('[name=fid]')?.remove();
    builder.querySelector('[name=revision]')?.remove();
    changed();
    notice.textContent = '已导入，名称和资料来源以保存时服务器查到的智能体版本为准。';
  } catch {
    notice.textContent = '请选择有效的工作流 JSON 文件（最大 64 KB）。';
  }
};
if (run) document.querySelector('#cost').textContent = saved.reduce((n,s) => n+(s.repeat||1),0);
for (const button of document.querySelectorAll('.source')) {
  button.onclick = () => {
    const {name,key,mode} = button.dataset;
    if (nodes.children.length >= 6) { notice.textContent = '最多可添加 6 个节点'; return; }
    addStep(name,key,mode);
    changed();
  };
}
start.querySelector('.out').onclick = () => pick(start);
document.addEventListener('keydown',e => { if (e.key === 'Escape') pick(null); });
document.querySelector('#linear').onclick = () => {
  for (const node of list()) {
    node.querySelector('.routing').value = 'auto';
    incoming.set(node,new Set());
  }
  pick(null);
  changed();
};
document.querySelector('#team').onclick=()=>{
  const members=[...document.querySelectorAll('.team-member')].map(select=>select.selectedOptions[0]);
  if (members.some(m=>!m) || new Set(members.map(m=>m.value)).size!==3) {
    notice.textContent='请选择三个不同的智能体，主管需使用普通对话模式。';
    return;
  }
  if (list().length && !confirm('使用协作模板新建画布？当前未保存的编辑会丢失。')) return;
  const [leader,a,b]=members.map(option=>{
    const [agent,version]=option.value.split('/').map(Number);
    return {agent,version,...option.dataset};
  });
  pick(null);
  loadSteps([{...leader,kind:'supervisor',parents:[]},{...a,parents:[0]},{...b,parents:[0]},
    {...leader,parents:[1,2],mapping:'根据两位执行者的结果回答原任务：{{input}}\\n执行者 A：{{2}}\\n执行者 B：{{3}}'}]);
  builder.querySelector('[name=fid]')?.remove();
  builder.querySelector('[name=revision]')?.remove();
  nameInput.value=leader.name.slice(0,38)+' · 协作任务';
  changed();
};
builder.oninput = event => {
  if (event.target.closest('.parents')) return;
  changed();
};
builder.onsubmit = event => {
  const items = list();
  const rules = items.map(node => ({
    parents: node.querySelector('.routing').value === 'auto' ? null : parents(node).map(p => items.indexOf(p)),
    op: node.querySelector('.op').value, term: node.querySelector('.term').value,
    mapping: node.querySelector('.mapping').value, kind: node.querySelector('.kind').value,
    failure: node.querySelector('.failure').value, stop: node.querySelector('.stop').disabled ? '' : node.querySelector('.stop').value,
    repeat: Number(node.querySelector('.repeat').value), approval: node.querySelector('.approval').checked
  }));
  if (!items.length || cyclic() || items.some(n => n.querySelector('.routing').value === 'custom' && !parents(n).length)) {
    event.preventDefault();
    notice.textContent = !items.length ? '请至少添加一个智能体节点' : '存在回路或未连接的输入，请检查节点配置';
    return;
  }
  document.querySelector('#rules').value = JSON.stringify(rules);
};
document.querySelector('#saved').onchange = event => {
  if (!dirty || confirm('放弃未保存的修改？')) location.assign(event.target.value);
  else event.target.value = location.pathname;
};
refresh();
const graphView = document.querySelector('.graph');
const viewport = document.querySelector('.viewport');
let scale = 1;
let panX = 0;
let panY = 0;
function transformGraph() {
  graphView.style.transform = 'translate('+panX+'px,'+panY+'px) scale('+scale+')';
  document.querySelector('#centerView').textContent = Math.round(scale*100)+'%';
  draw();
}
document.querySelector('#zoomOut').onclick = () => { scale = Math.max(.4,scale-.1); transformGraph(); };
document.querySelector('#zoomIn').onclick = () => { scale = Math.min(2,scale+.1); transformGraph(); };
document.querySelector('#centerView').onclick = () => {
  scale = 1;
  panX = panY = viewport.scrollTop = viewport.scrollLeft = 0;
  transformGraph();
};
viewport.onpointerdown = event => {
  if (event.button !== 0 || event.target.closest('.node')) return;
  const x = event.clientX-panX;
  const y = event.clientY-panY;
  viewport.setPointerCapture(event.pointerId);
  viewport.onpointermove = move => {
    panX = move.clientX-x;
    panY = move.clientY-y;
    transformGraph();
  };
};
viewport.onlostpointercapture = () => { viewport.onpointermove = null; };
new ResizeObserver(draw).observe(document.querySelector('.graph'));
if (document.querySelector('.run .queued,.run .running')) {
  setTimeout(() => { if (!dirty && !document.querySelector('[name=prompt]').value) location.reload(); },3000);
}
