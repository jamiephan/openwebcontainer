// `require('readline/promises')` — promise-based readline API (Node 20).
import { promises } from './readline.js';

const { Interface, Readline, createInterface } = promises;

export default promises;
export { Interface, Readline, createInterface };
