const picker = document.getElementById('tool');
const frame = document.getElementById('engine');
const statusLine = document.getElementById('engine-status');
function loadingFailed() {
  statusLine.hidden = false;
  statusLine.textContent = '工程工具加载失败，请刷新页面或重新登录。';
}
picker.onchange = () => location.assign(picker.value);
frame.onload = () => {
  const doc = frame.contentDocument;
  const nav = doc?.querySelector('.feature-rail');
  if (!nav) return loadingFailed();
  const style = doc.createElement('link');
  style.rel = 'stylesheet';
  style.href = '/account/assets/engineering.css';
  // The embedded app needs its navigation buttons, but the outer page owns the visible menu.
  style.onerror = loadingFailed;
  style.onload = () => {
    const target = nav.querySelector('[data-page="' + picker.value + '"]');
    if (!target || doc.defaultView.getComputedStyle(nav).display !== 'none') return loadingFailed();
    doc.documentElement.dataset.theme = document.documentElement.classList.contains('night') ? 'dark' : 'light';
    target.click();
    statusLine.hidden = true;
    frame.hidden = false;
  };
  doc.head.append(style);
  new MutationObserver(() => {
    const active = nav.querySelector('[aria-current="page"]')?.dataset.page;
    if (active && active !== picker.value) {
      picker.value = active;
      frame.title = picker.selectedOptions[0].textContent;
      document.title = frame.title + ' · Personal Agent';
      history.replaceState(null, '', active);
    }
  }).observe(nav, {attributes:true, subtree:true, attributeFilter:['aria-current']});
};
frame.src = '/engineering#' + picker.value;
