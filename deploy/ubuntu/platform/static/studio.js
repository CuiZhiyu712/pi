for (const form of document.querySelectorAll('.studio')) {
  const field = key => form.elements.namedItem(key);
  const report = message => { form.querySelector('output').textContent = message; };
  const version = field('version')?.value || '0';
  const endpoint = form.dataset.url;
  function apply(values) {
    for (const [key,value] of Object.entries(values)) field(key).value = value;
  }
  form.querySelector('.preset').onchange = event => {
    const preset = {
      research: ['资料研究', '根据资料回答{{领域}}问题，注明依据和不确定项。', '领域=产品', 'private', 'text'],
      review: ['代码审查', '审查提供的{{语言}}代码，按风险排序说明问题、复现步骤及测试建议。', '语言=Python', 'chat', 'text'],
      classify: ['文本分类', '从{{类别}}中选择一项。返回字段 label 和 reason。', '类别=咨询、投诉、建议', 'chat', 'json']
    }[event.target.value];
    if (!preset || (field('instruction').value && !confirm('使用模板替换当前编辑内容？'))) return;
    const [name,instruction,variables,mode,format] = preset;
    apply({name,instruction,variables,mode,format});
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
    apply(saved[1]);
    report('草稿已读取。');
  });
  const history = form.querySelector('.history');
  if (history) history.ontoggle = () => {
    if (!history.open) return;
    studio(({versions}) => {
      const select = history.querySelector('select');
      const restore = history.querySelector('button');
      const diff = history.querySelector('pre');
      const keys = ['名称','资料','指令','输出格式','输出上限'];
      const latest = versions[0];
      select.replaceChildren(...versions.map(([v,name]) => new Option('v'+v+' · '+name,v)));
      select.selectedIndex = Math.min(1,versions.length-1);
      select.onchange = () => {
        const previous = versions[select.selectedIndex];
        const changes = [];
        keys.forEach((label,i) => {
          if (previous[i+1] !== latest[i+1]) changes.push(label+'\n− '+previous[i+1]+'\n+ '+latest[i+1]);
        });
        diff.textContent = changes.length ? '所选版本 → v'+latest[0]+'\n'+changes.join('\n') : '与当前版本一致';
        restore.disabled = !changes.length;
        restore.onclick = () => {
          const [,name,mode,instruction,format,max_tokens] = previous;
          apply({name,mode,instruction,variables:'',format,max_tokens});
          report('已恢复至编辑区，保存后生效。');
        };
      };
      select.onchange();
    });
  };
  form.onsubmit = event => {
    try {
      const values = new Map();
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
}
