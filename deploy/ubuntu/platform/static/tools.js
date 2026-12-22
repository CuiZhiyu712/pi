const picker = document.getElementById('tool');
const frame = document.getElementById('engine');
picker.onchange = () => location.assign(picker.value);
frame.onload = () => {
  const doc = frame.contentDocument;
  const nav = doc?.querySelector('.feature-rail');
  if (!nav) return;
  const style = doc.createElement('link');
  style.rel = 'stylesheet';
  style.href = '/account/assets/engineering.css';
  doc.head.append(style);
  doc.documentElement.dataset.theme = document.documentElement.classList.contains('night') ? 'dark' : 'light';
  nav.querySelector('[data-page="' + picker.value + '"]')?.click();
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
