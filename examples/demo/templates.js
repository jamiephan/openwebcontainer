// Starter projects for the demo. Each template is a small but real app:
//   label / group  — shown in the template picker (grouped into <optgroup>s)
//   files          — FileSystemTree mounted at the project root (built from flat paths below)
//   open           — file opened in the editor
//   command        — typed into the first terminal after mounting
//   test           — used by tests/e2e/templates.mjs: { port, expect } where `expect` is text the
//                    rendered preview must contain
// Versions are the current majors: Vite 8 (Rolldown) and Tailwind CSS 4 run their WebAssembly
// builds, which use node:wasi and worker_threads.

const json = (o) => JSON.stringify(o, null, 2) + '\n';

/** Build a FileSystemTree from `{ 'dir/file.js': 'contents' }`. */
function tree(flat) {
  const root = {};
  for (const [p, contents] of Object.entries(flat)) {
    const parts = p.split('/');
    let dir = root;
    for (const seg of parts.slice(0, -1)) dir = (dir[seg] ??= { directory: {} }).directory;
    dir[parts.at(-1)] = { file: { contents } };
  }
  return root;
}

const css = `:root { font-family: system-ui, sans-serif; color: #1f2933; background: #f7f9fb; }
body { margin: 0; display: grid; place-items: center; min-height: 100vh; }
main { text-align: center; padding: 2rem; }
h1 { font-size: 2.4rem; margin: 0 0 .5rem; }
p { color: #52606d; }
button { font: inherit; padding: .5em 1.2em; border-radius: 8px; border: 1px solid #cbd2d9; background: #fff; cursor: pointer; }
button:hover { border-color: #3e7bfa; }
code { background: #e4e7eb; padding: 2px 6px; border-radius: 4px; }
`;

export const templates = {
  // ------------------------------------------------------------------ full-stack
  next: {
    label: 'Next.js (App Router)',
    group: 'Full-stack',
    open: 'app/page.js',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'Hello from Next.js' },
    files: tree({
      'package.json': json({
        name: 'next-app',
        private: true,
        scripts: { dev: 'next dev --webpack', build: 'next build --webpack', start: 'next start' },
        dependencies: { next: '^16.5.0', react: '^19.2.0', 'react-dom': '^19.2.0' },
      }),
      'next.config.mjs': '/** @type {import("next").NextConfig} */\nexport default {};\n',
      'app/layout.js': `import './globals.css';

export const metadata = { title: 'Next.js on OpenWebContainer' };

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
      'app/page.js': `import Counter from './counter';

// A React Server Component: rendered by the Next.js server running inside your browser.
export default async function Page() {
  const renderedAt = new Date().toISOString();
  return (
    <main>
      <h1>Hello from Next.js</h1>
      <p>Server-rendered at <code>{renderedAt}</code> on Node {process.version}.</p>
      <Counter />
      <p>Edit <code>app/page.js</code> and save — Fast Refresh updates the page.</p>
    </main>
  );
}
`,
      'app/counter.js': `'use client';
import { useState } from 'react';

export default function Counter() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>count is {count}</button>;
}
`,
      'app/api/hello/route.js': `export function GET() {
  return Response.json({ hello: 'world', at: new Date().toISOString() });
}
`,
      'app/globals.css': css,
    }),
  },

  sveltekit: {
    label: 'SvelteKit',
    group: 'Full-stack',
    open: 'src/routes/+page.svelte',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Hello from SvelteKit' },
    files: tree({
      'package.json': json({
        name: 'sveltekit-app',
        private: true,
        type: 'module',
        scripts: { dev: 'vite dev', build: 'vite build', preview: 'vite preview' },
        devDependencies: { '@sveltejs/kit': '^3.5.0', '@sveltejs/adapter-node': '^6.0.0', '@sveltejs/vite-plugin-svelte': '^7.3.0', svelte: '^5.60.0', vite: '^8.4.0' },
      }),
      // SvelteKit 3: configuration is passed to the Vite plugin (svelte.config.js is gone)
      'vite.config.js': "import { sveltekit } from '@sveltejs/kit/vite';\nimport adapter from '@sveltejs/adapter-node';\nimport { defineConfig } from 'vite';\n\nexport default defineConfig({ plugins: [sveltekit({ adapter: adapter() })] });\n",
      'src/app.html': '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1" />\n    %sveltekit.head%\n  </head>\n  <body>\n    <div style="display: contents">%sveltekit.body%</div>\n  </body>\n</html>\n',
      'src/routes/+page.server.js': 'export function load() {\n  return { time: new Date().toISOString(), node: process.version };\n}\n',
      'src/routes/+page.svelte': `<script>
  let { data } = $props();
  let count = $state(0);
</script>

<main>
  <h1>Hello from SvelteKit</h1>
  <p>Loaded on the server at <code>{data.time}</code> (Node {data.node}).</p>
  <button onclick={() => count++}>count is {count}</button>
</main>

<style>
  main { font-family: system-ui, sans-serif; text-align: center; padding: 4rem 1rem; }
  h1 { color: #ff3e00; }
  button { font: inherit; padding: 0.5em 1.2em; border-radius: 8px; border: 1px solid #ccc; background: #fff; cursor: pointer; }
</style>
`,
    }),
  },

  astro: {
    label: 'Astro',
    group: 'Full-stack',
    open: 'src/pages/index.astro',
    command: 'npm install && npm run dev',
    test: { port: 4321, expect: 'Hello from Astro' },
    files: tree({
      'package.json': json({ name: 'astro-site', private: true, type: 'module', scripts: { dev: 'astro dev', build: 'astro build' }, dependencies: { astro: '^7.4.0' } }),
      'astro.config.mjs': "import { defineConfig } from 'astro/config';\n\nexport default defineConfig({ devToolbar: { enabled: false } });\n",
      'src/layouts/Layout.astro': `---
const { title } = Astro.props;
---
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>{title}</title>
  </head>
  <body>
    <slot />
  </body>
</html>

<style is:global>
  body { font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; background: #0d0f1a; color: #e6e7f0; }
  h1 { background: linear-gradient(90deg, #ff5d01, #b845ed); -webkit-background-clip: text; color: transparent; font-size: 2.6rem; }
</style>
`,
      'src/pages/index.astro': `---
import Layout from '../layouts/Layout.astro';
const posts = [
  { slug: 'hello', title: 'Hello, world' },
  { slug: 'islands', title: 'Islands architecture' },
];
---
<Layout title="Astro on OpenWebContainer">
  <main>
    <h1>Hello from Astro</h1>
    <p>Rendered at build/request time: {new Date().toISOString()}</p>
    <ul>{posts.map((p) => <li><a href={\`/posts/\${p.slug}\`}>{p.title}</a></li>)}</ul>
  </main>
</Layout>
`,
      'src/pages/posts/[slug].astro': `---
import Layout from '../../layouts/Layout.astro';
export function getStaticPaths() {
  return [{ params: { slug: 'hello' } }, { params: { slug: 'islands' } }];
}
const { slug } = Astro.params;
---
<Layout title={slug}>
  <main><h1>{slug}</h1><p><a href="/">← home</a></p></main>
</Layout>
`,
    }),
  },

  nuxt: {
    label: 'Nuxt',
    group: 'Full-stack',
    open: 'app/app.vue',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'Hello from Nuxt' },
    files: tree({
      'package.json': json({
        name: 'nuxt-app',
        private: true,
        type: 'module',
        scripts: { dev: 'nuxt dev', build: 'nuxt build', preview: 'nuxt preview' },
        dependencies: { nuxt: '^4.7.0', vue: '^3.5.0', 'vue-router': '^4.6.0' },
      }),
      'nuxt.config.ts': 'export default defineNuxtConfig({\n  devtools: { enabled: false },\n  telemetry: false,\n});\n',
      'app/app.vue': `<script setup>
// useFetch runs on the server during SSR (Nitro, in a worker thread) and hydrates on the client.
const { data } = await useFetch('/api/hello');
const count = ref(0);
</script>

<template>
  <main>
    <h1>Hello from Nuxt</h1>
    <p>{{ data?.message }}</p>
    <button @click="count++">count is {{ count }}</button>
    <p>Edit <code>app/app.vue</code> or <code>server/api/hello.ts</code> and save.</p>
  </main>
</template>

<style>
main { font-family: system-ui, sans-serif; text-align: center; padding: 4rem 1rem; }
h1 { color: #00dc82; }
button { font: inherit; padding: 0.5em 1.2em; border-radius: 8px; border: 1px solid #ccc; background: #fff; cursor: pointer; }
code { background: #eef1f4; padding: 2px 6px; border-radius: 4px; }
</style>
`,
      'server/api/hello.ts': "export default defineEventHandler(() => ({\n  message: `Rendered by Nitro on Node ${process.version} at ${new Date().toISOString()}`,\n}));\n",
    }),
  },

  // ------------------------------------------------------------------ frontend (Vite)
  react: {
    label: 'React',
    group: 'Frontend (Vite)',
    open: 'src/App.jsx',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Hello from React' },
    files: tree({
      'package.json': json({
        name: 'react-app',
        private: true,
        type: 'module',
        scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
        dependencies: { react: '^19.2.0', 'react-dom': '^19.2.0' },
        devDependencies: { vite: '^8.4.0', '@vitejs/plugin-react': '^6.3.0' },
      }),
      'vite.config.js': "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n\nexport default defineConfig({ plugins: [react()] });\n",
      'index.html': '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <title>React + Vite</title>\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.jsx"></script>\n  </body>\n</html>\n',
      'src/main.jsx': "import { StrictMode } from 'react';\nimport { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\nimport './index.css';\n\ncreateRoot(document.getElementById('root')).render(\n  <StrictMode>\n    <App />\n  </StrictMode>,\n);\n",
      'src/App.jsx': `import { useState } from 'react';

export default function App() {
  const [count, setCount] = useState(0);
  return (
    <main>
      <h1>Hello from React</h1>
      <button onClick={() => setCount((c) => c + 1)}>count is {count}</button>
      <p>Edit <code>src/App.jsx</code> and save to test HMR.</p>
    </main>
  );
}
`,
      'src/index.css': css,
    }),
  },

  vue: {
    label: 'Vue',
    group: 'Frontend (Vite)',
    open: 'src/App.vue',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Hello from Vue' },
    files: tree({
      'package.json': json({
        name: 'vue-app',
        private: true,
        type: 'module',
        scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
        dependencies: { vue: '^3.5.0' },
        devDependencies: { vite: '^8.4.0', '@vitejs/plugin-vue': '^6.1.0' },
      }),
      'vite.config.js': "import { defineConfig } from 'vite';\nimport vue from '@vitejs/plugin-vue';\n\nexport default defineConfig({ plugins: [vue()] });\n",
      'index.html': '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <title>Vue + Vite</title>\n  </head>\n  <body>\n    <div id="app"></div>\n    <script type="module" src="/src/main.js"></script>\n  </body>\n</html>\n',
      'src/main.js': "import { createApp } from 'vue';\nimport App from './App.vue';\nimport './style.css';\n\ncreateApp(App).mount('#app');\n",
      'src/App.vue': `<script setup>
import { ref, computed } from 'vue';

const count = ref(0);
const double = computed(() => count.value * 2);
</script>

<template>
  <main>
    <h1>Hello from Vue</h1>
    <button @click="count++">count is {{ count }}</button>
    <p>double: {{ double }} — edit <code>src/App.vue</code> to test HMR.</p>
  </main>
</template>

<style scoped>
h1 { color: #42b883; }
</style>
`,
      'src/style.css': css,
    }),
  },

  svelte: {
    label: 'Svelte',
    group: 'Frontend (Vite)',
    open: 'src/App.svelte',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Hello from Svelte' },
    files: tree({
      'package.json': json({
        name: 'svelte-app',
        private: true,
        type: 'module',
        scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
        devDependencies: { vite: '^8.4.0', svelte: '^5.60.0', '@sveltejs/vite-plugin-svelte': '^7.3.0' },
      }),
      'vite.config.js': "import { defineConfig } from 'vite';\nimport { svelte } from '@sveltejs/vite-plugin-svelte';\n\nexport default defineConfig({ plugins: [svelte()] });\n",
      'index.html': '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <title>Svelte + Vite</title>\n  </head>\n  <body>\n    <div id="app"></div>\n    <script type="module" src="/src/main.js"></script>\n  </body>\n</html>\n',
      'src/main.js': "import { mount } from 'svelte';\nimport App from './App.svelte';\nimport './app.css';\n\nmount(App, { target: document.getElementById('app') });\n",
      'src/App.svelte': `<script>
  let count = $state(0);
  let double = $derived(count * 2);
</script>

<main>
  <h1>Hello from Svelte</h1>
  <button onclick={() => count++}>count is {count}</button>
  <p>double: {double} — edit <code>src/App.svelte</code> to test HMR.</p>
</main>

<style>
  h1 { color: #ff3e00; }
</style>
`,
      'src/app.css': css,
    }),
  },

  tailwind: {
    label: 'Tailwind CSS',
    group: 'Frontend (Vite)',
    open: 'index.html',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Hello from Tailwind' },
    files: tree({
      'package.json': json({
        name: 'tailwind-app',
        private: true,
        type: 'module',
        scripts: { dev: 'vite', build: 'vite build' },
        devDependencies: { vite: '^8.4.0', tailwindcss: '^4.3.0', '@tailwindcss/vite': '^4.3.0' },
      }),
      'vite.config.js': "import { defineConfig } from 'vite';\nimport tailwindcss from '@tailwindcss/vite';\n\nexport default defineConfig({ plugins: [tailwindcss()] });\n",
      'index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Tailwind CSS + Vite</title>
  </head>
  <body class="min-h-screen bg-linear-to-br from-sky-50 to-indigo-100 flex items-center justify-center">
    <main class="rounded-2xl bg-white/80 shadow-xl p-10 text-center space-y-4">
      <h1 class="text-4xl font-bold text-sky-600">Hello from Tailwind</h1>
      <p class="text-slate-600">Tailwind CSS 4 compiles these utility classes inside your browser.</p>
      <button id="btn" class="rounded-lg bg-indigo-600 px-4 py-2 text-white hover:bg-indigo-500">count is 0</button>
    </main>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
`,
      'src/main.js': "import './style.css';\n\nlet n = 0;\nconst btn = document.getElementById('btn');\nbtn.addEventListener('click', () => (btn.textContent = `count is ${++n}`));\n",
      'src/style.css': '@import "tailwindcss";\n',
    }),
  },

  vite: {
    label: 'Vanilla JS (Vite)',
    group: 'Frontend (Vite)',
    open: 'main.js',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Vite + HMR' },
    files: tree({
      'package.json': json({ name: 'vite-demo', version: '1.0.0', private: true, type: 'module', scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^8.4.0' } }),
      'index.html': `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Vite in OpenWebContainer</title><link rel="stylesheet" href="/style.css" /></head>
  <body>
    <div id="app"></div>
    <script type="module" src="/main.js"></script>
  </body>
</html>
`,
      'style.css': 'body { font: 18px system-ui; margin: 3rem; color: #213547 }\nbutton { font-size: 16px; padding: .4em 1em }\n',
      'main.js': `import { counter } from './counter.js';

document.querySelector('#app').innerHTML = \`
  <h1>Vite + HMR ⚡</h1>
  <p>Edit <code>main.js</code> or <code>style.css</code> and save — the page updates instantly.</p>
  <button id="count"></button>
\`;
counter(document.querySelector('#count'));
`,
      'counter.js': `export function counter(el) {
  let n = 0;
  const render = () => (el.textContent = \`count is \${n}\`);
  el.addEventListener('click', () => { n++; render(); });
  render();
}
`,
    }),
  },

  // ------------------------------------------------------------------ backend
  express: {
    label: 'Express',
    group: 'Backend & APIs',
    open: 'index.js',
    command: 'npm install && npm start',
    test: { port: 3000, expect: 'Hello from Express' },
    files: tree({
      'package.json': json({ name: 'express-demo', version: '1.0.0', private: true, scripts: { start: 'node index.js' }, dependencies: { express: '^4.21.0' } }),
      'index.js': `const express = require('express');
const os = require('os');

const app = express();
let hits = 0;

app.get('/', (req, res) => {
  hits++;
  res.send(\`<!doctype html>
<style>body{font:16px system-ui;margin:3rem;color:#222}code{background:#eee;padding:2px 6px;border-radius:4px}</style>
<h1>Hello from Express 👋</h1>
<p>This server runs <b>inside your browser</b> on OpenWebContainer.</p>
<p>Node <code>\${process.version}</code> on <code>\${os.platform()}/\${os.arch()}</code> · visits: <b>\${hits}</b></p>
<p><a href="/api/time">/api/time</a> · edit <code>index.js</code>, save, then run <code>npm start</code> again.</p>\`);
});

app.get('/api/time', (req, res) => res.json({ now: new Date().toISOString(), uptime: process.uptime() }));

app.listen(3000, () => console.log('Express listening on http://localhost:3000'));
`,
    }),
  },

  fastify: {
    label: 'Fastify',
    group: 'Backend & APIs',
    open: 'server.js',
    command: 'npm install && npm start',
    test: { port: 3000, expect: 'Hello from Fastify' },
    files: tree({
      'package.json': json({ name: 'fastify-api', private: true, scripts: { start: 'node server.js' }, dependencies: { fastify: '^5.12.0' } }),
      'server.js': `const fastify = require('fastify')({ logger: true });

const todos = [{ id: 1, title: 'Try Fastify in the browser', done: true }];

fastify.get('/', async (request, reply) =>
  reply.type('text/html').send('<h1>Hello from Fastify</h1><p>Try <a href="/todos">GET /todos</a></p>'),
);

fastify.get('/todos', async () => todos);

fastify.post('/todos', {
  schema: { body: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } } },
}, async (request, reply) => {
  const todo = { id: todos.length + 1, title: request.body.title, done: false };
  todos.push(todo);
  return reply.code(201).send(todo);
});

fastify.listen({ port: 3000, host: '0.0.0.0' });
`,
    }),
  },

  hono: {
    label: 'Hono',
    group: 'Backend & APIs',
    open: 'index.js',
    command: 'npm install && npm start',
    test: { port: 3000, expect: 'Hello from Hono' },
    files: tree({
      'package.json': json({ name: 'hono-app', private: true, type: 'module', scripts: { start: 'node index.js' }, dependencies: { hono: '^4.13.0', '@hono/node-server': '^2.1.0' } }),
      'index.js': `import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { logger } from 'hono/logger';

const app = new Hono();
app.use(logger());

app.get('/', (c) => c.html('<h1>Hello from Hono</h1><p><a href="/api/hello/browser">/api/hello/:name</a></p>'));
app.get('/api/hello/:name', (c) => c.json({ hello: c.req.param('name'), runtime: process.version }));

serve({ fetch: app.fetch, port: 3000 }, (info) => console.log(\`Hono listening on http://localhost:\${info.port}\`));
`,
    }),
  },

  koa: {
    label: 'Koa',
    group: 'Backend & APIs',
    open: 'index.js',
    command: 'npm install && npm start',
    test: { port: 3000, expect: 'Hello from Koa' },
    files: tree({
      'package.json': json({ name: 'koa-app', private: true, scripts: { start: 'node index.js' }, dependencies: { koa: '^3.3.0', '@koa/router': '^15.0.0' } }),
      'index.js': `const Koa = require('koa');
const Router = require('@koa/router');

const app = new Koa();
const router = new Router();

app.use(async (ctx, next) => {
  const start = Date.now();
  await next();
  ctx.set('X-Response-Time', \`\${Date.now() - start}ms\`);
});

router.get('/', (ctx) => {
  ctx.type = 'html';
  ctx.body = '<h1>Hello from Koa</h1><p><a href="/api/info">/api/info</a></p>';
});
router.get('/api/info', (ctx) => {
  ctx.body = { node: process.version, platform: process.platform };
});

app.use(router.routes()).use(router.allowedMethods());
app.listen(3000, () => console.log('Koa listening on http://localhost:3000'));
`,
    }),
  },

  socketio: {
    label: 'Socket.IO chat',
    group: 'Backend & APIs',
    open: 'index.js',
    command: 'npm install && npm start',
    test: { port: 3000, expect: 'connected as' },
    files: tree({
      'package.json': json({ name: 'socketio-chat', private: true, scripts: { start: 'node index.js' }, dependencies: { express: '^4.21.0', 'socket.io': '^4.8.0' } }),
      'index.js': `const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');

const app = express();
const server = createServer(app);
const io = new Server(server);

app.get('/', (req, res) => res.sendFile(__dirname + '/index.html'));

io.on('connection', (socket) => {
  socket.emit('hello', socket.id);
  socket.on('chat', (msg) => io.emit('chat', \`\${socket.id.slice(0, 4)}: \${msg}\`));
});

server.listen(3000, () => console.log('Socket.IO chat on http://localhost:3000 — open it in two tabs'));
`,
      'index.html': `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Socket.IO chat</title>
    <style>body { font: 16px system-ui; margin: 2rem; } #log { min-height: 8rem; } input { font: inherit; padding: .3em; }</style>
  </head>
  <body>
    <h1>Socket.IO chat</h1>
    <p id="status">connecting…</p>
    <ul id="log"></ul>
    <form id="form"><input id="msg" autocomplete="off" placeholder="say something" /> <button>Send</button></form>
    <script src="/socket.io/socket.io.js"></script>
    <script>
      const socket = io();
      const $ = (id) => document.getElementById(id);
      socket.on('hello', (id) => ($('status').textContent = 'connected as ' + id));
      socket.on('chat', (m) => $('log').appendChild(Object.assign(document.createElement('li'), { textContent: m })));
      $('form').onsubmit = (e) => { e.preventDefault(); socket.emit('chat', $('msg').value); $('msg').value = ''; };
    </script>
  </body>
</html>
`,
    }),
  },

  // ------------------------------------------------------------------ Node.js
  typescript: {
    label: 'TypeScript (tsx)',
    group: 'Node.js',
    open: 'src/server.ts',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'Hello from TypeScript' },
    files: tree({
      'package.json': json({ name: 'ts-server', private: true, scripts: { dev: 'tsx watch src/server.ts', typecheck: 'tsc --noEmit' }, devDependencies: { tsx: '^4.20.0', typescript: '^5.9.0', '@types/node': '^22.0.0' } }),
      'tsconfig.json': json({ compilerOptions: { target: 'ES2022', module: 'commonjs', moduleResolution: 'node', strict: true, esModuleInterop: true, types: ['node'] }, include: ['src'] }),
      'src/server.ts': `import { createServer } from 'node:http';
import { greet, type Greeting } from './greet';

const server = createServer((_req, res) => {
  const g: Greeting = greet('TypeScript');
  res.setHeader('content-type', 'text/html');
  res.end(\`<h1>\${g.message}</h1><p>at \${g.at.toISOString()} — edit src/*.ts and tsx restarts the server</p>\`);
});

server.listen(3000, () => console.log('listening on http://localhost:3000'));
`,
      'src/greet.ts': `export interface Greeting {
  message: string;
  at: Date;
}

export const greet = (name: string): Greeting => ({ message: \`Hello from \${name}\`, at: new Date() });
`,
    }),
  },

  node: {
    label: 'Plain Node.js',
    group: 'Node.js',
    open: 'index.mjs',
    command: 'node index.mjs',
    files: tree({
      'index.mjs': `import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

console.log('Hello from Node', process.version, 'in', process.cwd());
for (const f of await readdir('.')) {
  const hash = createHash('sha256').update(await readFile(f)).digest('hex').slice(0, 12);
  console.log(' -', f, hash);
}
await sleep(300);
console.log({ argv: process.argv, platform: process.platform, memory: process.memoryUsage().heapUsed > 0 });
`,
      'README.md': '# Plain Node.js\n\nRun `node index.mjs`, `node` (REPL) or `npm init -y && npm i lodash`.\n',
    }),
  },
};
