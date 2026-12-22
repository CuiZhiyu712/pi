const get = id => document.getElementById(id);
if (location.hash === '#importer') get('importer').showModal();
get('source').onchange = event => {
  const external = Boolean(event.target.value);
  get('file').hidden = external;
  get('file').querySelector('input').disabled = external;
};
if (get('versions')) {
  const initial = JSON.parse(get('rows').textContent);
  let total = initial.total;
  let pending;
  const selected = new Set();
  let matches = [];
  let offset = 0;
  get('versions').onchange = e => location.assign(e.target.value);
  function describe() {
    get('counts').textContent = '共 '+total+' 行 · 第 '+(Math.floor(offset/10)+1)+' 页 · 已选 '+selected.size+' 行';
    get('execute').disabled = !selected.size || !document.querySelector('.mapping input:checked');
    get('execute').textContent = '运行选中行（'+selected.size+'）';
    get('selection').replaceChildren();
    for (const index of selected) {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = 'row';
      input.value = index;
      get('selection').append(input);
    }
  }
  function draw() {
    get('records').replaceChildren();
    for (const [i,row] of matches) {
      const tr = get('records').insertRow();
      const choice = document.createElement('input');
      choice.type = 'checkbox';
      choice.setAttribute('aria-label','选择第 '+(i+1)+' 行');
      choice.checked = selected.has(i);
      choice.onchange = () => {
        if (choice.checked && selected.size >= 10) {
          choice.checked = false;
          alert('每批最多 10 行');
          return;
        }
        if (choice.checked) selected.add(i); else selected.delete(i);
        describe();
      };
      tr.insertCell().append(choice);
      const parent = initial.lineage;
      const source = parent?.[1][i];
      tr.insertCell().textContent = (i+1)+' · d'+initial.did+'-r'+(i+1) + (source ? ' ← d'+parent[0]+'-r'+source : '');
      for (const value of row) {
        const cell = tr.insertCell();
        cell.textContent = value ?? '—';
        cell.title = cell.textContent;
      }
    }
    get('prev').disabled = offset === 0;
    get('next').disabled = offset+10 >= total;
    describe();
  }
  function filter() {
    selected.clear();
    load(0);
  }
  async function load(start) {
    pending?.abort();
    const column = get('column').value;
    const keyword = get('keyword').value.toLowerCase().trim();
    if (initial.total <= 10 || (!start && !keyword)) {
      matches = initial.rows.map((row,i) => [i,row]).filter(([,row]) =>
        !keyword || (column === '' ? row : [row[column]]).some(value => String(value ?? '').toLowerCase().includes(keyword)));
      total = keyword ? matches.length : initial.total;
    } else {
      const controller = pending = new AbortController();
      get('records').replaceChildren();
      matches = [];
      describe();
      get('prev').disabled = get('next').disabled = true;
      get('counts').textContent = '正在读取样本…';
      try {
        const response = await fetch(location.pathname+'/rows', {
          method:'POST',signal:controller.signal,body:new URLSearchParams({keyword,column,offset:start})
        });
        if (!response.ok) throw new Error();
        const page = await response.json();
        if (controller.signal.aborted) return;
        matches = page.rows;
        total = page.total;
      } catch {
        if (!controller.signal.aborted) get('counts').textContent = '读取失败，请清空筛选或刷新重试。';
        return;
      }
    }
    offset = start;
    draw();
  }
  get('prev').onclick = () => load(offset-10);
  get('next').onclick = () => load(offset+10);
  get('column').onchange = filter;
  get('keyword').oninput = filter;
  get('resetFilter').onclick = () => { get('keyword').value = get('column').value = ''; filter(); };
  get('clearRows').onclick = () => { selected.clear(); draw(); };
  get('batch').onchange = describe;
  get('batch').onsubmit = () => confirm('确认将 '+selected.size+' 行的选定字段发送给目标并使用 API 额度？');
  filter();
}
