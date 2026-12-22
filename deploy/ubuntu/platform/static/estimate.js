const estimate = document.querySelector('#estimate');
if (estimate) estimate.onsubmit = event => {
  event.preventDefault();
  const [hit, input, output] = Array.from(estimate.querySelectorAll('input'), field => field.valueAsNumber);
  const tokens = estimate.dataset;
  estimate.querySelector('output').textContent = tokens.input && tokens.output && tokens.hit
    ? '预估费用 ' + ((tokens.hit * hit + (tokens.input - tokens.hit) * input + tokens.output * output) / 1000000).toFixed(6)
    : '缺少完整的用量记录';
};
