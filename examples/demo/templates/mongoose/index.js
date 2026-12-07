import { createServer } from 'node:http';
import mongoose from 'mongoose';
import { startMongoLite } from './mongo-lite/server.js';
import { Todo } from './models/Todo.js';

// There is no mongod in the browser, so unless MONGODB_URI points at a real MongoDB, start
// mongo-lite: a demo-only MongoDB wire-protocol server (see mongo-lite/server.js) that keeps
// the collections in mongo-lite.sqlite with node:sqlite.
const uri = process.env.MONGODB_URI;
if (!uri) await startMongoLite({ port: 27017, file: 'mongo-lite.sqlite' });
await mongoose.connect(uri ?? 'mongodb://127.0.0.1:27017/demo');

// Seed a couple of todos the first time the database is created.
if ((await Todo.countDocuments()) === 0) {
  await Todo.create([{ title: 'Try Mongoose in the browser', done: true }, { title: 'Add a todo from the form below' }]);
}

const escape = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

async function page() {
  const todos = await Todo.find().sort({ createdAt: 1 });
  return `<!doctype html>
<title>Mongoose todos</title>
<style>body{font:16px system-ui;margin:3rem;color:#222}li{margin:.3rem 0}.done{text-decoration:line-through;color:#888}code{background:#eee;padding:2px 6px;border-radius:4px}</style>
<h1>Mongoose todos</h1>
<p>Mongoose talking to <code>mongo-lite</code>, a demo-only MongoDB stand-in on <code>node:sqlite</code> (<code>mongo-lite.sqlite</code>). JSON API: <a href="/api/todos">/api/todos</a></p>
<ul>${todos.map((t) => `<li><label><input type="checkbox" data-id="${t.id}" ${t.done ? 'checked' : ''}> <span class="${t.done ? 'done' : ''}">${escape(t.title)}</span></label> <button data-delete="${t.id}">×</button></li>`).join('')}</ul>
<form><input name="title" placeholder="New todo" required> <button>Add</button></form>
<script>
const api = (path, method, body) => fetch('/api/todos' + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then(() => location.reload());
document.querySelector('form').onsubmit = (e) => { e.preventDefault(); api('', 'POST', { title: e.target.title.value }); };
document.querySelectorAll('[data-id]').forEach((el) => (el.onchange = () => api('/' + el.dataset.id, 'PATCH', { done: el.checked })));
document.querySelectorAll('[data-delete]').forEach((el) => (el.onclick = () => api('/' + el.dataset.delete, 'DELETE')));
</script>`;
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

const server = createServer(async (req, res) => {
  const json = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  try {
    const [, api, resource, id] = req.url.split('?')[0].split('/');
    if (!api) return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(await page());
    if (api !== 'api' || resource !== 'todos') return json(404, { error: 'Not found' });
    if (req.method === 'GET' && !id) return json(200, await Todo.find().sort({ createdAt: 1 }));
    if (req.method === 'GET') return json(200, await Todo.findById(id).orFail());
    if (req.method === 'POST') {
      const { title } = await readJson(req);
      return json(201, await Todo.create({ title }));
    }
    if (req.method === 'PATCH') {
      const { title, done } = await readJson(req);
      const todo = await Todo.findById(id).orFail();
      if (title !== undefined) todo.title = title;
      if (done !== undefined) todo.done = done;
      return json(200, await todo.save());
    }
    if (req.method === 'DELETE') return json(200, await Todo.findByIdAndDelete(id).orFail());
    json(405, { error: 'Method not allowed' });
  } catch (err) {
    json(400, { error: err.message });
  }
});

server.listen(3000, () => console.log('Mongoose todos on http://localhost:3000'));
