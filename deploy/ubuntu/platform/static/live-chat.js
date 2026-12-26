// Keep the composer mounted while a queued turn streams or reconnects.
(() => {
  const $ = selector => document.querySelector(selector);
  const wrap = $('.chatwrap');
  const base = wrap.dataset.spaceUrl;
  const form = $('#composer');
  const input = form.elements.question;
  const status = $('#chat-status');
  const files = $('#file-status');
  const agent = $('#agent');
  const mode = form.elements.mode;
  function syncScope() {
    const bound = (agent?.selectedOptions[0].dataset.bound ?? mode.dataset.bound)==='1';
    for (const choice of mode.options) {
      if (choice.value==='chat') continue;
      choice.hidden = bound && !choice.selected;
      choice.textContent = bound ? '已绑定知识库' : choice.value==='private' ? '私人资料' : '共享知识库';
    }
  }
  agent?.addEventListener('change',syncScope);
  syncScope();
  const messages = $('.messages');
  const submit = form.querySelector('.send');
  const upload = $('#chat-upload');
  const picker = upload.elements.file;
  let sending = false;
  let uploading = false;

  async function post(url, data) {
    const response = await fetch(url,{method:'POST',body:data,headers:{Accept:'application/json'}});
    if (response.status===401) throw Error('登录已过期，请重新登录。');
    if (response.status===413) throw Error('文件超过 4 MB。');
    if (!response.headers.get('content-type')?.includes('application/json')) throw Error('请求未确认，请检查登录和历史记录。');
    const body = await response.json();
    if (!response.ok) throw Error(body.error || '操作失败，请稍后重试。');
    return body;
  }

  function controls() {
    submit.disabled = sending || uploading;
    if (agent) agent.disabled = sending;
    $('#attach').disabled = uploading;
    form.setAttribute('aria-busy',String(sending));
  }

  function follow(job, answer) {
    sending = true;
    controls();
    const events = new EventSource(base+'turns/'+job+'/events');
    let panel = document.querySelector('.turn-trace[data-job="'+job+'"]');
    if (!panel) {
      panel = document.createElement('details');
      panel.className='turn-trace';
      panel.hidden=true;
      answer.after(panel);
    }
    events.addEventListener('trace',event=>{
      const steps=JSON.parse(event.data);
      const title=document.createElement('summary');
      title.textContent='执行详情 · '+steps.at(-1).stage;
      panel.hidden=false;
      panel.replaceChildren(title);
      for (const step of steps) {
        const line=document.createElement('p');
        line.textContent=[step.stage,step.model,step.ms!=null && step.ms+' ms',
          step.total_tokens!=null && step.total_tokens+' Tokens',step.sources?.join('、')].filter(Boolean).join(' · ');
        panel.append(line);
      }
    });
    events.onopen = () => { status.textContent = '正在回答，可以继续输入下一条消息。'; };
    events.onerror = () => {
      if (events.readyState===EventSource.CLOSED) {
        sending = false;
        controls();
        status.textContent = '连接已关闭，请检查登录并从历史对话查看结果。';
      } else status.textContent = '正在恢复回答连接…';
    };
    events.onmessage = event => {
      const data = JSON.parse(event.data);
      const nearBottom = $('#latest').getBoundingClientRect().top < innerHeight + 60;
      answer.textContent = data.text;
      if (data.final) {
        events.close();
        if (data.sources.length) {
          const sources = document.createElement('small');
          sources.textContent = '参考资料　'+data.sources.join(' · ');
          answer.append(sources);
        }
        status.textContent = '';
        sending = false;
        controls();
      }
      if (nearBottom) $('#latest').scrollIntoView({block:'nearest'});
    };
  }

  function selectChat(chat, title, name) {
    const field = document.createElement('input');
    field.type = 'hidden';
    field.name = 'chat';
    field.value = chat;
    form.append(field);
    agent.closest('label').hidden = true;
    $('.messages strong').textContent = name;
    const url = base+chat+'/#latest';
    history.replaceState(null,'',url);
    const item = document.createElement('a');
    item.href = url;
    item.title = title;
    item.setAttribute('aria-current','page');
    const label = document.createElement('span');
    const meta = document.createElement('small');
    meta.textContent = name;
    label.append(title,meta);
    item.append(agent.closest('label').querySelector('svg').cloneNode(true),label);
    $('.history-items').prepend(item);
    $('.history-heading small').textContent = $('.history-items').querySelectorAll('a').length;
    $('#no-history')?.remove();
    $('#history-search').hidden = false;
    $('#history-search').value = '';
    $('#history-empty').hidden = true;
  }


  input.onkeydown = event => {
    if (event.key!=='Enter' || event.shiftKey || event.isComposing || event.keyCode===229) return;
    event.preventDefault();
    if (!event.repeat && !submit.disabled && input.value.trim()) form.requestSubmit();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (sending || uploading || !input.value.trim()) return;
    const data = new FormData(form);
    const name = agent?.selectedOptions[0].textContent;
    sending = true;
    controls();
    status.textContent = '正在提交…';
    try {
      const result = await post(form.action,data);
      if (!data.has('chat')) selectChat(result.chat,result.title,name);
      if (input.value===data.get('question')) input.value = '';
      wrap.classList.remove('empty');
      $('.welcome')?.remove();
      $('.shortcuts')?.remove();
      messages.hidden = false;
      const question = document.createElement('article');
      question.className = 'bubble';
      question.textContent = data.get('question');
      const answer = document.createElement('article');
      answer.className = 'answer';
      answer.textContent = '正在准备回答…';
      $('#latest').before(question,answer);
      input.focus({preventScroll:true});
      $('#latest').scrollIntoView({block:'center'});
      follow(result.job,answer);
    } catch (error) {
      sending = false;
      controls();
      status.textContent = error.message;
    }
  };
  const pending = $('[data-follow]');
  if (pending) follow(pending.dataset.follow,pending);

  const memory = $('#memory form');
  memory.onsubmit = async event => {
    event.preventDefault();
    const data = new FormData(memory);
    if (event.submitter?.value==='forget') data.set('memory','');
    try {
      const result = await post(memory.action,data);
      memory.elements.memory.defaultValue = result.memory;
      $('#memory').close();
      files.textContent = result.memory ? '已保存空间长期记忆。' : '已清空空间长期记忆。';
    } catch (error) { memory.querySelector('output').textContent = error.message; }
  };
  $('#memory').onclose = () => {
    memory.elements.memory.value = memory.elements.memory.defaultValue;
    memory.querySelector('output').textContent = '';
  };

  async function attach(file) {
    if (uploading) return;
    if (!file || !/\.(docx|pdf|md|markdown|txt)$/i.test(file.name) || file.size>4194304) {
      files.textContent = '请上传单个不超过 4 MB 的 DOCX、PDF、MD 或 TXT。旧版 DOC 请先另存为 DOCX。';
      return;
    }
    uploading = true;
    controls();
    files.textContent = '正在上传并建立索引…';
    try {
      const data = new FormData();
      data.append('file',file);
      data.append('folder',upload.elements.folder.value);
      const result = await post(upload.action,data);
      const bound = (agent?.selectedOptions[0].dataset.bound ?? mode.dataset.bound)==='1';
      if (!bound) mode.value = 'private';
      files.textContent = result.title+' 已保存至 '+upload.elements.folder.selectedOptions[0].textContent+
        (bound ? '。智能体仍按绑定范围检索，请检查此库是否已勾选。' : '，已切换为检索本空间私人资料。');
      const entry = document.createElement('form');
      entry.action = base+'docs/'+result.id+'/delete';
      entry.method = 'post';
      const button = document.createElement('button');
      button.textContent = '删除';
      entry.append(result.title+' · 索引中 ',button);
      upload.after(entry);
      $('.quick summary').textContent = '私人资料 · '+document.querySelectorAll('.quick form[action$="/delete"]').length+' 份';
      picker.value = '';
    } catch (error) { files.textContent = error.message; }
    finally { uploading = false; controls(); }
  }

  $('#attach').onclick = () => {
    const file = document.createElement('input');
    file.type = 'file';
    file.accept = picker.accept;
    file.onchange = () => attach(file.files[0]);
    file.click();
  };
  upload.onsubmit = event => { event.preventDefault(); attach(picker.files[0]); };
  wrap.addEventListener('documentdrop',event=>attach(event.detail));
})();
