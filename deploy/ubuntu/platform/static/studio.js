for (const form of document.querySelectorAll('.studio')) {
  const field = key => form.elements.namedItem(key);
  const report = message => { form.querySelector('output').textContent = message; };
  const version = field('version')?.value || '0';
  const endpoint = form.dataset.url;
  const boxes = [...form.querySelectorAll('[name=libraries]')];
  const mode = field('mode');
  const labels = [...mode.options].map(option=>option.textContent);
  function scope() {
    const checked = boxes.filter(box=>box.checked);
    if (checked.length) mode.value = checked.some(box=>box.value.startsWith('p')) ? 'private' : 'shared';
    for (const option of mode.options) {
      option.hidden = checked.length>0 && !option.selected;
      option.textContent = checked.length ? '仅检索已选 '+checked.length+' 个库' : labels[option.index];
    }
  }
  for (const box of boxes) box.onchange = scope;
  scope();
  function apply(values) {
    invalidate();
    const {libraries=[],tools=[],threshold=0,rerank=true,...fields}=values;
    field('threshold').value=threshold;
    field('rerank').value=rerank ? 'yes':'no';
    for (const box of form.querySelectorAll('[name=tools]')) box.checked=tools.includes(box.value);
    if (libraries.some(key=>!boxes.some(box=>box.value===key))) {
      report('部分知识库已不可用，请重新选择。');
      return false;
    }
    for (const box of boxes) box.checked=libraries.includes(box.value);
    for (const [key,value] of Object.entries(fields)) field(key).value = value ?? '';
    scope();
    return true;
  }
  form.querySelector('.preset').onchange = event => {
    const preset = {
      planner: ['规划助手','拆解任务，列出依赖、里程碑、风险和验收条件。信息不足时先澄清，不声称已经执行。','','chat','text','请为这个目标制定可执行计划：{{input}}'],
      knowledge: ['知识库助手','只依据检索资料回答，标注出处。证据不足或相互冲突时明确指出。','','private','text','请根据资料回答：{{input}}'],
      research: ['资料研究', '根据资料回答{{领域}}问题，注明依据和不确定项。', '领域=产品', 'private', 'text'],
      review: ['代码审查', '审查提供的{{语言}}代码，按风险排序说明问题、复现步骤及测试建议。', '语言=Python', 'chat', 'text'],
      classify: ['文本分类', '从{{类别}}中选择一项。返回字段 label 和 reason。', '类别=咨询、投诉、建议', 'chat', 'json']
    }[event.target.value];
    if (!preset || (field('instruction').value && !confirm('使用模板替换当前编辑内容？'))) return;
    const [name,instruction,variables,mode,format,user_prompt=''] = preset;
    apply({name,instruction,variables,mode,format,user_prompt,temperature:'',top_k:3,max_tokens:''});
  };
  async function studio(callback, options) {
    try {
      const response = await fetch(endpoint,options);
      if (!response.ok) throw Error();
      callback(await response.json());
    } catch {
      report('操作失败，请检查登录和当前版本。');
    }
  }
  form.querySelector('.save').onclick = () => {
    const body = new FormData(form);
    body.set('version',version);
    body.delete('question');
    studio(() => report('草稿已保存。'), {method:'POST',body});
  };
  form.querySelector('.load').onclick = () => studio(({saved}) => {
    if (!saved) return report('没有保存的草稿。');
    if (!confirm((saved[0] === Number(version) ? '' : '草稿基于旧版本。')+'用草稿替换编辑区内容？')) return;
    if (!apply(saved[1])) return;
    report('草稿已读取。');
  });
  const history = form.querySelector('.history');
  if (history) history.ontoggle = () => {
    if (!history.open) return;
    studio(({versions}) => {
      const select = history.querySelector('select');
      const restore = history.querySelector('button');
      const diff = history.querySelector('pre');
      const keys = ['名称','资料','系统提示词','输出格式','输出上限','用户提示词','温度','检索片段数','知识库','工具','最低匹配分','重排序'];
      const latest = versions[0];
      select.replaceChildren(...versions.map(([v,name]) => new Option('v'+v+' · '+name,v)));
      select.selectedIndex = Math.min(1,versions.length-1);
      select.onchange = () => {
        const previous = versions[select.selectedIndex];
        const changes = [];
        keys.forEach((label,i) => {
          const old = previous[i+1], current = latest[i+1];
          const same = (i===8 || i===9) ? old.length===current.length && old.every(id=>current.includes(id)) : old===current;
          if (!same) changes.push(label+'\n− '+previous[i+1]+'\n+ '+latest[i+1]);
        });
        diff.textContent = changes.length ? '所选版本 → v'+latest[0]+'\n'+changes.join('\n') : '与当前版本一致';
        restore.disabled = !changes.length;
        restore.onclick = () => {
          const [,name,mode,instruction,format,max_tokens,user_prompt,temperature,top_k,libraries,tools,threshold,rerank] = previous;
          if (!apply({name,mode,instruction,variables:'',format,max_tokens,user_prompt,temperature,top_k,libraries,tools,threshold,rerank})) return;
          report('已恢复至编辑区，保存后生效。');
        };
      };
      select.onchange();
    });
  };
  form.onsubmit = event => {
    try {
      const values = new Map();
      const prompt=field('user_prompt').value.trim();
      if (prompt && prompt.split('{{input}}').length!==2) throw Error('用户提示词须包含一个 {{input}}。');
      for (const line of field('variables').value.split('\n')) {
        if (!line.trim()) continue;
        const index = line.indexOf('=');
        const key = line.slice(0,index).trim();
        const value = line.slice(index+1).trim();
        if (index < 1 || !key || !value || values.has(key)) throw Error('请按 名称=值 填写变量，不可重名。');
        values.set(key,value);
      }
      let instruction = field('instruction').value.trim().replace(/{{([^{}]+)}}/g, (_,key) => {
        if (!values.has(key.trim())) throw Error('缺少变量 '+key);
        return values.get(key.trim());
      });
      if (!instruction) throw Error('请填写指令。');
      if (instruction.length > 2000) throw Error('变量替换后指令超过 2000 字。');
      if (event.submitter?.matches('.debug') && !field('question').value.trim()) throw Error('请填写试跑问题。');
      form.addEventListener('formdata', e => e.formData.set('instruction',instruction), {once:true});
      report('');
    } catch (error) {
      event.preventDefault();
      report(error.message);
    }
  };
  const candidate = form.querySelector('#candidate');
  form.querySelector('#suggest').onclick=()=>{
    const base=field('instruction').value.trim();
    const additions=[];
    if (mode.value!=='chat' && !base.includes('引用')) additions.push('只使用匹配资料，逐条引用出处，缺少证据时指出信息缺口。');
    if (!/不确定|不足|澄清/.test(base)) additions.push('关键信息不足时先提出澄清问题，不推测事实。');
    if (field('format').value==='json' && !base.includes('JSON')) additions.push('只返回一个合法的 JSON 对象。');
    else if (!/格式|输出|返回|回答/.test(base)) additions.push('输出先给结论，再列依据和可执行的下一步。');
    candidate.value=[base,...additions].filter(Boolean).join('\n');
  };
  form.querySelector('#accept-prompt').onclick=()=>{
    if (!candidate.value.trim() || candidate.value.length>2000) return report('请先生成并检查建议，最多 2000 字。');
    field('instruction').value=candidate.value;
    report('已应用建议，保存为新版本后可在评测中心对比。');
  };
  const preview = form.querySelector('#preview-kb');
  const results = form.querySelector('#kb-results');
  let pending;
  function invalidate() {
    pending?.abort();
    preview.disabled=false;
    results.replaceChildren();
  }
  form.addEventListener('input',invalidate);
  preview.onclick = async () => {
    pending=new AbortController();
    const {signal}=pending;
    preview.disabled=true;
    results.textContent='检索中…';
    try {
      const response=await fetch(preview.dataset.url,{
        method:'POST',body:new FormData(form),headers:{Accept:'application/json'},signal
      });
      const data=await response.json();
      if (signal.aborted) return;
      results.textContent=response.ok ? '匹配到 '+data.docs.length+' 个片段' : data.error || '请检查访问权限。';
      for (const [label,text] of data.docs || []) {
        const item=document.createElement('details');
        const title=document.createElement('summary');
        title.textContent=label;
        item.append(title,text);
        results.append(item);
      }
    } catch {
      if (!signal.aborted) results.textContent='检索失败，请检查登录状态。';
    } finally {
      if (!signal.aborted) preview.disabled=false;
    }
  };
  const preset=form.querySelector('.preset');
  preset.disabled=false;
  const template=new URLSearchParams(location.search).get('preset');
  if (template && !field('instruction').value) {
    preset.value=template;
    if (preset.value) preset.dispatchEvent(new Event('change'));
  }
}
