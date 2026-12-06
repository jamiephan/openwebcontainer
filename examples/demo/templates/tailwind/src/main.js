import './style.css';

let n = 0;
const btn = document.getElementById('btn');
btn.addEventListener('click', () => (btn.textContent = `count is ${++n}`));
