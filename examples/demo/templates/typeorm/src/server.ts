import { createServer, type IncomingMessage } from 'node:http';
import { AppDataSource } from './data-source.js';
import { Todo } from './entities/Todo.js';

const todos = AppDataSource.getRepository(Todo);

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

async function page() {
  const list = await todos.find({ order: { id: 'ASC' } });
  return `<!doctype html>
<title>TypeORM todos</title>
<style>body{font:16px system-ui;margin:3rem;color:#222}li{margin:.3rem 0}.done{text-decoration:line-through;color:#888}code{background:#eee;padding:2px 6px;border-radius:4px}</style>
<h1>TypeORM todos</h1>
<p>TypeORM on <code>node:sqlite</code>, stored in <code>database.sqlite</code>. JSON API: <a href="/api/todos">/api/todos</a></p>
<ul>${list.map((t) => `<li><label><input type="checkbox" data-id="${t.id}" ${t.done ? 'checked' : ''}> <span class="${t.done ? 'done' : ''}">${escape(t.title)}</span></label> <button data-delete="${t.id}">×</button></li>`).join('')}</ul>
<form><input name="title" placeholder="New todo" required> <button>Add</button></form>
<script>
const api = (path, method, body) => fetch('/api/todos' + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then(() => location.reload());
document.querySelector('form').onsubmit = (e) => { e.preventDefault(); api('', 'POST', { title: e.target.title.value }); };
document.querySelectorAll('[data-id]').forEach((el) => (el.onchange = () => api('/' + el.dataset.id, 'PATCH', { done: el.checked })));
document.querySelectorAll('[data-delete]').forEach((el) => (el.onclick = () => api('/' + el.dataset.delete, 'DELETE')));
</script>`;
}

async function readJson(req: IncomingMessage) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

const server = createServer(async (req, res) => {
  const json = (status: number, data: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  try {
    const [, api, resource, rawId] = (req.url ?? '/').split('?')[0].split('/');
    const id = Number(rawId);
    if (!api) return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(await page());
    if (api !== 'api' || resource !== 'todos') return json(404, { error: 'Not found' });
    if (req.method === 'GET' && !rawId) return json(200, await todos.find({ order: { id: 'ASC' } }));
    if (req.method === 'GET') return json(200, await todos.findOneByOrFail({ id }));
    if (req.method === 'POST') {
      const { title } = await readJson(req);
      return json(201, await todos.save(todos.create({ title: String(title) })));
    }
    if (req.method === 'PATCH') {
      const todo = await todos.findOneByOrFail({ id });
      const { title, done } = await readJson(req);
      return json(200, await todos.save(todos.merge(todo, { title, done })));
    }
    if (req.method === 'DELETE') return json(200, await todos.remove(await todos.findOneByOrFail({ id })));
    json(405, { error: 'Method not allowed' });
  } catch (err) {
    json(400, { error: String(err instanceof Error ? err.message : err) });
  }
});

// No top-level await: in the container, tsx compiles every file to CommonJS.
AppDataSource.initialize()
  .then(async () => {
    // Seed a couple of todos the first time the database is created.
    if ((await todos.count()) === 0) {
      await todos.save([todos.create({ title: 'Try TypeORM in the browser', done: true }), todos.create({ title: 'Add a todo from the form below' })]);
    }
    server.listen(3000, () => console.log('TypeORM todos on http://localhost:3000'));
  })
  .catch((error) => console.log(error));
