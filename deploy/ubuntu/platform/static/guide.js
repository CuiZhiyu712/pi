// Render the module handbook on demand, sharing its Markdown source with GitHub.
(() => {
  const config = document.currentScript.dataset;
  const header = document.querySelector('main > header') || document.querySelector('.onboarding');
  if (!header) return;
  const modules = {
    overview: ['空间概览','overview','studio catalog evaluations'],
    home: ['私人工作台','','memories studio data runs'],
    memories: ['记忆中心','memories','home studio'],
    rag_eval: ['RAG 检索评测','evaluations/rag','datasets data portal evaluations'],
    run_metrics: ['工具与任务评测','runs/metrics','runs studio flows evaluations'],
    runs: ['运行中心','runs','home flows evaluations'],
    market: ['模板市场','market','studio shares'],
    studio: ['智能体管理','agents','home flows datasets'],
    flows: ['工作流中心','flows','studio runs evaluations'],
    catalog: ['数据中心','catalog','datasets data evaluations'],
    datasets: ['结构化数据集','datasets','studio evaluations classification'],
    data: ['私人资料库','data','home portal'],
    evaluations: ['评测中心','evaluations','rag_eval run_metrics datasets classification applications'],
    classification: ['ML 分类评测','classification','catalog evaluations'],
    experiments: ['实验对比与复核',null,'evaluations datasets studio'],
    applications: ['应用发布','applications','studio evaluations runs'],
    models: ['模型与工具','models','runs plugins settings'],
    portal: ['共享知识库','/account/','data home'],
    shares: ['资源共享','shares','catalog studio'],
  };
  if (config.admin === '1') Object.assign(modules, {
    plugins: ['工具注册与审批','plugins','models settings conversation'],
    exchange: ['资源关联','exchange','catalog agent-data ml-data'],
    opik_transfer: ['Opik 实验','tools/agent-evaluation','exchange agent-evaluation'],
    console: ['管理控制台','console','portal exchange plugins'],
    conversation: ['工程对话','tools/conversation','settings console'],
    'engineering-studio': ['工程智能体','tools/studio','agent-data exchange'],
    'agent-data': ['Agent 数据与 Opik','tools/agent-data','engineering-studio agent-evaluation'],
    'ml-data': ['标注与 Label Studio','tools/ml-data','exchange ml-evaluation'],
    'agent-evaluation': ['Opik 实验','tools/agent-evaluation','agent-data exchange'],
    'ml-evaluation': ['ML 实验与 MLflow','tools/ml-evaluation','ml-data classification'],
    roadmap: ['路线图','tools/roadmap','conversation agent-data'],
    settings: ['工程设置','tools/settings','plugins conversation'],
  });

  function node(tag, text, parent) {
    const element = document.createElement(tag);
    element.textContent = text;
    parent.append(element);
    return element;
  }

  const actions = node('div','',header);
  actions.className = 'module-actions';
  const help = node('button','使用说明',actions);
  help.id = 'module-guide';
  help.setAttribute('aria-haspopup','dialog');
  const theme = node('button','',actions);
  theme.id = 'top-theme';
  function paint(dark) {
    document.documentElement.classList.toggle('night',dark);
    theme.textContent = dark ? '浅色' : '深色';
    theme.title = dark ? '切换浅色主题' : '切换深色主题';
    const engine = document.querySelector('#engine')?.contentDocument;
    if (engine) engine.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }
  try { paint(localStorage.getItem('pa-theme') === 'night'); } catch { paint(false); }
  theme.onclick = () => {
    const dark = !document.documentElement.classList.contains('night');
    paint(dark);
    try {
      localStorage.setItem('pa-theme',dark ? 'night' : 'day');
      localStorage.setItem('personal-agent-theme',dark ? 'dark' : 'light');
    } catch { /* Keep the current page usable without browser storage. */ }
  };

  const dialog = node('dialog','',document.body);
  dialog.id = 'handbook';
  dialog.setAttribute('aria-labelledby','guide-heading');
  const bar = node('div','',dialog);
  const title = node('h2','',bar);
  title.id = 'guide-heading';
  const close = node('button','关闭',bar);
  close.onclick = () => dialog.close();
  const content = node('div','',dialog);
  dialog.onclose = () => content.replaceChildren();
  const entries = new Map();

  function link(parent,key) {
    const item = modules[key];
    if (!item || item[1] === null || config.space !== '1') return;
    const a = node('a',item[0],parent);
    a.href = item[1].startsWith('/') ? item[1] : config.base + item[1];
  }

  function render(key) {
    const [name,,next] = modules[key];
    const lines = entries.get(name);
    title.textContent = name;
    content.replaceChildren();
    node('p',lines[0],content);
    node('h3','怎么用',content);
    const list = node('ol','',content);
    for (const step of lines.filter(line => /^\d+\. /.test(line))) node('li',step.replace(/^\d+\. /,''),list);
    if (config.space === '1') {
      node('h3','关联模块 · 点击前往',content);
      const links = node('div','',content);
      for (const target of next.split(' ')) link(links,target);
    }
    node('h3','Agent 知识点与面试问答',content);
    for (const question of lines.filter(line => line.startsWith('- '))) {
      const at = question.indexOf('？');
      const detail = node('details','',content);
      node('summary',question.slice(2,at+1),detail);
      node('p',question.slice(at+1),detail);
    }
    const footer = node('div','',content);
    if (key !== 'overview' && config.space === '1') {
      node('button','从零跑通售后分流',footer).onclick = () => render('overview');
    }
    node('a','下载完整手册与面试问答',footer).href = '/account/assets/guide.md';
    footer.lastElementChild.download = 'Agent模块使用与面试问答.md';
    dialog.scrollTop = 0;
  }

  help.onclick = async () => {
    const picker = document.querySelector('#tool');
    const key = picker ? (picker.value === 'studio' ? 'engineering-studio' : picker.value)
      : config.space !== '1' && config.module === 'home' ? 'overview' : config.module;
    title.textContent = '使用说明';
    content.textContent = '正在加载…';
    dialog.showModal();
    try {
      if (!entries.size) {
        const response = await fetch('/account/assets/guide.md');
        if (!response.ok) throw Error();
        for (const block of (await response.text()).split(/^## /m).slice(1)) {
          const [name,...lines] = block.split(/\r?\n/).filter(Boolean);
          entries.set(name,lines);
        }
      }
      if (dialog.open) render(Object.hasOwn(modules,key) ? key : 'overview');
    } catch {
      content.textContent = '说明加载失败，请关闭后重试。';
      node('a','打开完整手册',content).href = '/account/assets/guide.md';
    }
  };
})();
