// Route document drops to the private library and table drops to the dataset importer.
(() => {
  const chat = document.querySelector('.chatwrap');
  const dialog = document.querySelector('#upload, #importer');
  const form = dialog?.querySelector('form') || document.querySelector('#doc-import');
  const target = chat?.querySelector('#composer') || form;
  if (!target) return;
  document.addEventListener('dragover', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    target.style.outline = '2px dashed var(--brand)';
  });
  document.addEventListener('dragleave',event => {
    if (!event.relatedTarget) target.style.outline = '';
  });
  document.addEventListener('drop',event => {
    target.style.outline = '';
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    const files = event.dataTransfer.files;
    if (files.length!==1) return alert('每次请拖入一个文件。');
    if (chat) {
      if (document.querySelector('dialog:modal')) return;
      chat.dispatchEvent(new CustomEvent('documentdrop',{detail:files[0]}));
      return;
    }
    const field = form.elements.file;
    const extension = files[0].name.toLowerCase().match(/\.[^.]+$/)?.[0];
    if (!field.accept.split(',').includes(extension)) {
      alert('文档请拖到私人资料库，表格请拖到结构化数据集。旧版 Word 请先另存为 DOCX。');
      return;
    }
    if (dialog && !dialog.open) dialog.showModal();
    const section=form.closest('details');
    if (section) section.open=true;
    if (form.elements.source) {
      form.elements.source.value = '';
      form.elements.source.dispatchEvent(new Event('change'));
      if (!form.elements.name.value) form.elements.name.value = files[0].name.slice(0,-extension.length).slice(0,48);
    }
    field.files = files;
    field.dispatchEvent(new Event('change',{bubbles:true}));
    field.focus();
  });
})();
