const one = selector => document.querySelector(selector);
for (const button of document.querySelectorAll('[data-toggle]')) {
  button.onclick = () => document.body.classList.toggle('folded');
}
for (const button of document.querySelectorAll('[data-open]')) {
  button.onclick = () => document.getElementById(button.dataset.open).showModal();
}
for (const button of document.querySelectorAll('[data-close]')) {
  button.onclick = () => button.closest('dialog').close();
}
for (const form of document.querySelectorAll('[data-confirm]')) {
  form.onsubmit = () => confirm(form.dataset.confirm || '确认删除文档及索引？此操作无法撤销。');
}
const picker = one('#agent');
if (picker) {
  picker.onchange = () => {
    const config = picker.selectedOptions[0].dataset;
    one('#composer [name=version]').value = config.version;
    one('#composer [name=mode]').value = config.mode;
  };
  picker.onchange();
}
if (one('#filter')) {
  function filterFiles() {
    let count = 0;
    for (const file of document.querySelectorAll('tr[data-title]')) {
      const type = one('#type').value;
      file.hidden = (type && type !== file.dataset.ext) ||
        !file.dataset.title.toLowerCase().includes(one('#filter').value.trim().toLowerCase());
      if (!file.hidden) count++;
    }
    one('#nothing').hidden = Boolean(count);
  }
  one('#filter').oninput = filterFiles;
  one('#type').onchange = filterFiles;
  one('#testSearch').onclick = () => {
    one('#files').hidden = true;
    one('#searchbox').hidden = false;
    one('.tabs a').classList.remove('current');
    one('#testSearch').classList.add('current');
    one('#searchbox input').focus();
  };
  for (const button of document.querySelectorAll('.preview')) {
    button.onclick = async () => {
      button.disabled = true;
      try {
        const response = await fetch(button.dataset.url);
        if (!response.ok) throw new Error();
        const doc = await response.json();
        one('#preview h2').textContent = doc.title;
        one('#preview article').textContent = doc.body;
        one('#preview').showModal();
      } catch {
        alert('无法读取文档，请刷新或重新登录。');
      } finally { button.disabled = false; }
    };
  }
}
