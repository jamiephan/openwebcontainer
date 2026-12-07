import 'dotenv/config';
import { createServer } from 'node:http';
import { PrismaSqlite } from 'prisma-adapter-sqlite';
import { PrismaClient } from './generated/prisma/client.ts';
import { migrate } from './migrate.ts';

const url = process.env.DATABASE_URL ?? 'file:./dev.db';
migrate(url.replace(/^file:/, ''));

const prisma = new PrismaClient({ adapter: new PrismaSqlite({ url }) });

// Seed a couple of todos the first time the database is created.
if ((await prisma.todo.count()) === 0) {
  await prisma.todo.createMany({
    data: [{ title: 'Try Prisma in the browser', done: true }, { title: 'Add a todo from the form below' }],
  });
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

async function page() {
  const todos = await prisma.todo.findMany({ orderBy: { id: 'asc' } });
  return `<!doctype html>
<title>Prisma todos</title>
<style>body{font:16px system-ui;margin:3rem;color:#222}li{margin:.3rem 0}.done{text-decoration:line-through;color:#888}code{background:#eee;padding:2px 6px;border-radius:4px}</style>
<h1>Prisma todos</h1>
<p>Prisma ORM on <code>node:sqlite</code>, stored in <code>dev.db</code>. JSON API: <a href="/api/todos">/api/todos</a></p>
<ul>${todos.map((t) => `<li><label><input type="checkbox" data-id="${t.id}" ${t.done ? 'checked' : ''}> <span class="${t.done ? 'done' : ''}">${escape(t.title)}</span></label> <button data-delete="${t.id}">×</button></li>`).join('')}</ul>
<form><input name="title" placeholder="New todo" required> <button>Add</button></form>
<script>
const api = (path, method, body) => fetch('/api/todos' + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then(() => location.reload());
document.querySelector('form').onsubmit = (e) => { e.preventDefault(); api('', 'POST', { title: e.target.title.value }); };
document.querySelectorAll('[data-id]').forEach((el) => (el.onchange = () => api('/' + el.dataset.id, 'PATCH', { done: el.checked })));
document.querySelectorAll('[data-delete]').forEach((el) => (el.onclick = () => api('/' + el.dataset.delete, 'DELETE')));
</script>`;
}

async function readJson(req: import('node:http').IncomingMessage) {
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
    if (req.method === 'GET' && !rawId) return json(200, await prisma.todo.findMany({ orderBy: { id: 'asc' } }));
    if (req.method === 'GET') return json(200, await prisma.todo.findUniqueOrThrow({ where: { id } }));
    if (req.method === 'POST') {
      const { title } = await readJson(req);
      return json(201, await prisma.todo.create({ data: { title: String(title) } }));
    }
    if (req.method === 'PATCH') {
      const { title, done } = await readJson(req);
      return json(200, await prisma.todo.update({ where: { id }, data: { title, done } }));
    }
    if (req.method === 'DELETE') return json(200, await prisma.todo.delete({ where: { id } }));
    json(405, { error: 'Method not allowed' });
  } catch (err) {
    json(400, { error: String(err instanceof Error ? err.message : err) });
  }
});

server.listen(3000, () => console.log('Prisma todos on http://localhost:3000'));
