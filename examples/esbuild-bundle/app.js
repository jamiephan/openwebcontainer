// Mounted into the container as src/app.js: the entry point esbuild bundles for the browser.
import { capitalize, debounce } from 'lodash-es';
import { greeting } from './greeting.js';

const input = document.querySelector('input');
const out = document.querySelector('output');
const render = () => (out.textContent = greeting(capitalize(input.value || 'world')));
input.addEventListener('input', debounce(render, 150));
render();
document.body.dataset.ready = 'true';
