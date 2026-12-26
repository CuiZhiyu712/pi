// Keep the editor and any unsaved changes visible when a reference prevents deletion.
for (const form of document.querySelectorAll('.delete-resource')) {
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = form.querySelector('[type=submit]');
    const error = form.querySelector('output');
    error.textContent = '';
    submit.disabled = true;
    try {
      const response = await fetch(form.action, {
        method:'POST', body:new FormData(form), headers:{Accept:'application/json'}
      });
      if (response.status===404) {
        error.textContent = '资源已不存在或无权访问，请刷新页面。';
        return;
      }
      const result = await response.json();
      if (response.ok && result.location) location.replace(result.location);
      else error.textContent = result.error || '删除失败，请刷新后重试。';
    } catch {
      error.textContent = '无法确认删除结果，请检查登录状态并刷新页面。';
    } finally { submit.disabled = false; }
  };
}
