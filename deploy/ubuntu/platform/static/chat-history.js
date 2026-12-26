// Desktop history stays beside the chat. Narrow screens use a modal drawer.
(() => {
  const drawer = document.getElementById('chat-history');
  const toggle = document.getElementById('open-history');
  const close = document.getElementById('close-history');
  const search = document.getElementById('history-search');
  const mobile = matchMedia('(max-width: 1000px)');
  let collapsed = false;
  try { collapsed = localStorage.getItem('pa-chat-history') === 'closed'; }
  catch { /* Browser storage is optional. */ }

  function render() {
    if (drawer.open) drawer.close();
    if (!mobile.matches && !collapsed) {
      // A persistent panel should not steal focus from the message composer.
      drawer.open = true;
      const current = drawer.querySelector('[aria-current]');
      if (current) current.parentElement.scrollTop = current.offsetTop - current.parentElement.offsetTop;
    }
    toggle.setAttribute('aria-expanded', String(drawer.open));
  }

  function change() {
    if (mobile.matches) {
      if (drawer.open) drawer.close();
      else drawer.showModal();
      toggle.setAttribute('aria-expanded', String(drawer.open));
      return;
    }
    collapsed = drawer.open;
    render();
    (collapsed ? toggle : close).focus({preventScroll:true});
    try { localStorage.setItem('pa-chat-history', collapsed ? 'closed' : 'open'); }
    catch { /* Keep the in-page preference. */ }
  }

  toggle.onclick = close.onclick = change;
  drawer.onclose = () => toggle.setAttribute('aria-expanded', String(drawer.open));
  drawer.onclick = event => {
    if (mobile.matches && event.target === drawer && event.clientX > drawer.getBoundingClientRect().right) drawer.close();
  };
  if (search) search.oninput = () => {
    const keyword = search.value.trim().toLowerCase();
    let count = 0;
    for (const item of drawer.querySelectorAll('.history-items a')) {
      item.hidden = !item.textContent.toLowerCase().includes(keyword);
      if (!item.hidden) count++;
    }
    document.getElementById('history-empty').hidden = count > 0;
  };
  mobile.addEventListener('change', render);
  render();
})();
