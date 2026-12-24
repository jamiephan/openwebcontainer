// node:sqlite in the container: the page sends SQL to a small Node script over stdin and renders
// the JSON it prints. The database is a file (shop.db) in the container's file system, so every
// query sees the changes of the previous ones.
import { WebContainer } from '@openwebcontainer/nodejs';

const $ = (id) => document.getElementById(id);
const log = (text, cls = '') => $('log').append(Object.assign(document.createElement('span'), { className: cls, textContent: text }));

let wc;

/** Run one SQL statement in the container and return the parsed result. */
async function query(sql) {
  const proc = await wc.spawn('node', ['query.mjs']);
  let out = '';
  proc.output.pipeTo(new WritableStream({ write: (d) => (out += d) }));
  const stdin = proc.input.getWriter();
  await stdin.write(sql);
  await stdin.close();
  if ((await proc.exit) !== 0) throw new Error(out.trim());
  return JSON.parse(out);
}

function render(result) {
  const table = $('result');
  table.replaceChildren();
  if (!result.columns) {
    table.innerHTML = `<tr><td>${result.changes} row(s) changed</td></tr>`;
    return;
  }
  const tr = (cells, tag) => {
    const row = document.createElement('tr');
    for (const c of cells) row.append(Object.assign(document.createElement(tag), { textContent: c ?? 'NULL' }));
    return row;
  };
  table.append(tr(result.columns, 'th'), ...result.rows.map((r) => tr(result.columns.map((c) => r[c]), 'td')));
}

async function runEditor({ rethrow = false } = {}) {
  if (!wc) return;
  const sql = $('sql').value;
  log(`sqlite> ${sql.trim()}\n`, 'step');
  try {
    const t0 = performance.now();
    const result = await query(sql);
    render(result);
    log(`${result.rows ? `${result.rows.length} row(s)` : `${result.changes} change(s)`} in ${Math.round(performance.now() - t0)} ms\n`, 'ok');
  } catch (e) {
    log(`${e.message}\n`, 'err');
    if (rethrow) throw e;
  }
}

for (const b of document.querySelectorAll('[data-sql]')) {
  b.onclick = () => {
    $('sql').value = b.dataset.sql;
    runEditor();
  };
}
$('run').onclick = () => runEditor();
$('sql').onkeydown = (e) => (e.ctrlKey || e.metaKey) && e.key === 'Enter' && runEditor();

try {
  wc = await WebContainer.boot();
  // query.mjs is a file next to this one (see its tab); mount it into the container.
  await wc.mount({ 'query.mjs': { file: { contents: await (await fetch('query.mjs')).text() } } });
  await runEditor({ rethrow: true });
  const { rows } = await query('SELECT sqlite_version() AS v');
  log(`SQLite ${rows[0].v}\n`);
  $('run').disabled = false;
  document.body.dataset.status = 'done';
} catch (e) {
  log(`\n${e.stack || e}\n`, 'err');
  document.body.dataset.status = 'error';
}
