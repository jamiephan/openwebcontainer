// Source panel for the examples: shows the example's own files (main.js, index.html, …) next to
// the running demo, with a tab per file. Not part of OpenWebContainer: the build writes each
// example's sources to <name>/sources.json, and this script renders them into
// <aside id="code">. On narrow screens the page switches between "Demo" and "Code" with tabs.
const REPO = 'https://github.com/jamiephan/openwebcontainer/blob/main/examples';

const JS_KEYWORDS = new Set(
  ('await break case catch class const continue default delete do else export extends finally for from function if import in instanceof let new of ' +
    'return static super switch this throw try typeof var void while yield async true false null undefined').split(' '),
);

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const span = (cls, text) => `<span class="tk-${cls}">${esc(text)}</span>`;

/** A small JavaScript highlighter: comments, strings, template literals, numbers, keywords. */
function highlightJs(src) {
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`)|(\b\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?n?\b|\b0x[\da-f]+\b)|([A-Za-z_$][\w$]*)/gi;
  let out = '';
  let last = 0;
  for (const m of src.matchAll(re)) {
    out += esc(src.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1]) out += span('comment', m[0]);
    else if (m[2]) out += span('string', m[0]);
    else if (m[3]) out += span('number', m[0]);
    else if (JS_KEYWORDS.has(m[0])) out += span('keyword', m[0]);
    else if (src[last] === '(') out += span('fn', m[0]);
    else out += esc(m[0]);
  }
  return out + esc(src.slice(last));
}

/** HTML: tags, attributes and comments; inline <script> bodies are highlighted as JavaScript. */
function highlightHtml(src) {
  const re = /(<!--[\s\S]*?-->)|(<\/?[\w-]+)((?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)(\s*\/?>)|(<!doctype[^>]*>)/gi;
  let out = '';
  let last = 0;
  let inScript = false;
  for (const m of src.matchAll(re)) {
    const text = src.slice(last, m.index);
    out += inScript ? highlightJs(text) : esc(text);
    last = m.index + m[0].length;
    if (m[1] || m[5]) {
      out += span('comment', m[0]);
      continue;
    }
    const attrs = m[3].replace(/([\w:-]+)(=("[^"]*"|'[^']*'|[^\s>]+))?/g, (_, name, eq, value) => `\u0000a${name}\u0001${eq ? `=\u0000s${value}\u0001` : ''}`);
    out += span('tag', m[2]) + esc(attrs).replace(/\u0000a([^\u0001]*)\u0001/g, '<span class="tk-attr">$1</span>').replace(/\u0000s([^\u0001]*)\u0001/g, '<span class="tk-string">$1</span>') + span('tag', m[4]);
    inScript = m[2].toLowerCase() === '<script' && !/\bsrc=/.test(m[3]);
  }
  return out + esc(src.slice(last));
}

const highlight = (name, src) => (/\.(m?js|ts)$/.test(name) ? highlightJs(src) : /\.html?$/.test(name) ? highlightHtml(src) : esc(src));

async function render(aside) {
  const name = location.pathname.split('/').filter(Boolean).at(-1);
  const { files } = await (await fetch('sources.json')).json();
  const names = Object.keys(files);
  aside.innerHTML = `
    <div class="code-bar" role="tablist" aria-label="Source files"></div>
    <div class="code-actions"><button type="button" class="code-copy">Copy</button><a class="code-gh" target="_blank" rel="noopener">GitHub ↗</a></div>
    <pre class="code-body"><span class="code-gutter" aria-hidden="true"></span><code></code></pre>`;
  const bar = aside.querySelector('.code-bar');
  const code = aside.querySelector('code');
  const gutter = aside.querySelector('.code-gutter');
  const copy = aside.querySelector('.code-copy');
  const gh = aside.querySelector('.code-gh');
  let current = names[0];
  const show = (file) => {
    current = file;
    for (const b of bar.children) b.setAttribute('aria-selected', String(b.dataset.file === file));
    const src = files[file].replace(/\n$/, '');
    code.innerHTML = highlight(file, src);
    gutter.textContent = Array.from({ length: src.split('\n').length }, (_, i) => i + 1).join('\n');
    gh.href = `${REPO}/${name}/${file}`;
  };
  for (const file of names) {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: file, role: 'tab' });
    b.dataset.file = file;
    b.onclick = () => show(file);
    bar.append(b);
  }
  copy.onclick = async () => {
    await navigator.clipboard.writeText(files[current]);
    copy.textContent = 'Copied';
    setTimeout(() => (copy.textContent = 'Copy'), 1200);
  };
  show(current);
}

// Narrow screens: one pane at a time, switched with "Demo" / "Code" tabs.
function addViewTabs() {
  const tabs = document.createElement('nav');
  tabs.className = 'view-tabs';
  tabs.setAttribute('role', 'tablist');
  for (const view of ['demo', 'code']) {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: view === 'demo' ? 'Demo' : 'Code', role: 'tab' });
    b.onclick = () => {
      document.body.dataset.view = view;
      for (const t of tabs.children) t.setAttribute('aria-selected', String(t === b));
    };
    tabs.append(b);
  }
  tabs.firstChild.setAttribute('aria-selected', 'true');
  document.body.dataset.view = 'demo';
  document.querySelector('.ex').before(tabs);
}

const aside = document.getElementById('code');
if (aside) {
  addViewTabs();
  render(aside).catch((e) => (aside.textContent = `Could not load the sources: ${e.message}`));
}
