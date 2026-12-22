const historyPicker = document.querySelector('#history');
if (historyPicker) {
  historyPicker.onchange = () => location.assign(historyPicker.value);
  const misses = document.querySelector('#miss');
  misses.onchange = () => {
    for (const row of document.querySelectorAll('[data-miss=no]')) row.hidden = misses.checked;
    document.querySelector('#nomiss').hidden = !misses.checked || !!document.querySelector('[data-miss=yes]');
  };
}
const setup = document.querySelector('#setup');
if (setup) {
  if (location.hash === '#setup') setup.showModal();
  document.querySelector('#dataset').onchange = event => {
    location.assign('?dataset=' + event.target.value + '#setup');
  };
  const form = document.querySelector('#launch');
  const grading = form.elements.grading;
  if (grading) {
    grading.onchange = () => {
      document.querySelector('#grading-note').textContent = grading.value === 'judge_v1'
        ? '被测对象只收到输入列。每条回答额外预留一次调用，将问题、标准答案和回答交给 DeepSeek 裁判。准确性、完整性和相关性均达到 4/5 分才通过。'
        : '仅向被测对象发送输入列，标准答案留在服务器。';
    };
    grading.onchange();
  }
  form.onsubmit = () => {
    const [first, second] = form.querySelectorAll('[name=target]');
    if (first.value === second.value || form.elements.question.value === form.elements.reference.value) {
      alert('请选择不同的字段和不同的评测对象。');
      return false;
    }
    const judges = grading.value === 'judge_v1' ? (second.value ? 2 : 1) : 0;
    const cost = Number(form.elements.count.value) * (judges + Number(first.selectedOptions[0].dataset.cost) +
      Number(second.selectedOptions[0].dataset.cost || 0));
    const notice = judges ? '将问题、标准答案和回答发送给 DeepSeek 裁判。' : '';
    if (!confirm(notice + '本次评测占用 ' + cost + ' 次额度，确认运行？')) return false;
    second.disabled = !second.value;
    document.querySelector('#evaluate').disabled = true;
  };
}
