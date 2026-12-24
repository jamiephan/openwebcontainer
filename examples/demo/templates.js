// Starter projects for the demo. Each template is a real project in templates/<key>/. The
// framework starters are what each framework's own scaffolding CLI generates, kept as close
// to upstream as the container allows (see "changes" below):
//   language       — key of `languages` below (default nodejs); the picker shows one language at a time
//   label / group  — shown in the template picker (grouped into <optgroup>s)
//   source         — where the files come from (shown as the option's tooltip)
//   open           — file opened in the editor
//   command        — typed into the first terminal after mounting
//   server         — false when the command starts no web server (the preview says so)
//   test           — used by tests/e2e/templates.mjs: { port, expect } where `expect` is text the
//                    rendered preview must contain; without a port, the command must exit with 0
//                    and print it
// The build (scripts/build.mjs) packs every templates/<key>/ directory into
// dist/web/templates/<key>.json; `fetchTemplate()` turns that back into a FileSystemTree.
// Files stored as `_gitignore` are mounted as `.gitignore` so they don't affect this repository.

/** The demo's languages, in picker order. `hint` lists commands to try in the terminal. */
export const languages = {
  nodejs: { label: 'Node.js', hint: ['ls', 'npm i', 'node', 'cmd &'] },
  python: { label: 'Python', hint: ['python', 'pip install rich', 'python -m http.server'] },
  ruby: { label: 'Ruby', hint: ['ruby -v', "ruby -e 'puts 1 + 1'", 'gem list'] },
  php: { label: 'PHP', hint: ['php -v', "php -r 'echo PHP_OS;'", 'php -S localhost:8000'] },
  java: { label: 'Java', hint: ['java Main.java', 'javac Main.java', 'java -version'] },
};

/** Language of a template (key of `languages`). */
export const languageOf = (key) => templates[key].language ?? 'nodejs';

export const templates = {
  // ------------------------------------------------------------------ full-stack
  astro: {
    label: 'Astro',
    group: 'Full-stack',
    source: 'npm create astro@latest -- --template basics',
    open: 'src/pages/index.astro',
    command: 'npm install && npm run dev',
    test: { port: 4321, expect: 'To get started, open the' },
  },
  nuxt: {
    label: 'Nuxt',
    group: 'Full-stack',
    source: 'npm create nuxt@latest -- --template minimal',
    open: 'app/app.vue',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'Nuxt' },
  },
  sveltekit: {
    label: 'SvelteKit',
    group: 'Full-stack',
    source: 'npx sv create --template demo --types ts',
    open: 'src/routes/+page.svelte',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'SvelteKit app' },
  },
  'react-router': {
    label: 'React Router (framework)',
    group: 'Full-stack',
    // React Router 7: `react-router dev` 8 relaunches itself as `node --conditions=development`,
    // and the container's module resolver does not support custom conditions yet
    source: 'npx create-react-router@7',
    open: 'app/routes/home.tsx',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: "What's next?" },
  },
  next: {
    label: 'Next.js',
    group: 'Full-stack',
    // changes: webpack instead of Turbopack (no WebAssembly build); Tailwind CSS 3 (pure-JS PostCSS
    // plugin, tailwind.config.mjs) instead of 4, whose @tailwindcss/postcss needs lightningcss, a
    // native Node addon (.node) with no WASI build; next.config.mjs instead of next.config.ts,
    // which Next compiles to CommonJS with SWC and the WebAssembly build of SWC does not do that
    // module transform
    source: 'npx create-next-app@16 --yes',
    open: 'app/page.tsx',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'To get started, edit the' },
  },

  // ------------------------------------------------------------------ frontend (Vite)
  react: {
    label: 'React',
    group: 'Frontend (Vite)',
    source: 'npm create vite@latest -- --template react',
    open: 'src/App.jsx',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Count is 0' },
  },
  vue: {
    label: 'Vue',
    group: 'Frontend (Vite)',
    source: 'npm create vite@latest -- --template vue',
    open: 'src/components/HelloWorld.vue',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Count is 0' },
  },
  svelte: {
    label: 'Svelte',
    group: 'Frontend (Vite)',
    source: 'npm create vite@latest -- --template svelte',
    open: 'src/App.svelte',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Count is 0' },
  },
  vite: {
    label: 'Vanilla JS',
    group: 'Frontend (Vite)',
    source: 'npm create vite@latest -- --template vanilla',
    open: 'src/main.js',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Count is 0' },
  },
  tailwind: {
    label: 'Tailwind CSS',
    group: 'Frontend (Vite)',
    // Vite 7 + Tailwind CSS 3 (PostCSS): Vite 8 and Tailwind CSS 4 both depend on lightningcss,
    // a native Node addon (.node) with no WASI build
    source: 'Vite 7 + Tailwind CSS 3 (v3.tailwindcss.com/docs/guides/vite)',
    open: 'index.html',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Hello from Tailwind' },
  },
  solid: {
    label: 'Solid',
    group: 'Frontend (Vite)',
    source: 'npm create vite@latest -- --template solid',
    open: 'src/App.jsx',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Count is 0' },
  },
  preact: {
    label: 'Preact',
    group: 'Frontend (Vite)',
    source: 'npm create vite@latest -- --template preact',
    open: 'src/app.jsx',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Count is 0' },
  },
  lit: {
    label: 'Lit',
    group: 'Frontend (Vite)',
    source: 'npm create vite@latest -- --template lit',
    open: 'src/my-element.js',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Count is 0' },
  },
  qwik: {
    label: 'Qwik',
    group: 'Frontend (Vite)',
    source: 'npm create vite@latest -- --template qwik',
    open: 'src/app.jsx',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Count is 0' },
  },

  // ------------------------------------------------------------------ frontend (other build tools)
  angular: {
    label: 'Angular',
    group: 'Frontend',
    // changes: `"analytics": false` in angular.json (what `ng analytics disable` writes), so the
    // first `ng serve` in the terminal doesn't stop at the usage-data prompt
    source: 'npx @angular/cli@latest new ng-app --defaults',
    open: 'src/app/app.html',
    command: 'npm install && npm start',
    test: { port: 4200, expect: 'Congratulations! Your app is running.' },
  },

  // ------------------------------------------------------------------ graphics & P2P (Vite)
  threejs: {
    label: 'Three.js',
    group: 'Graphics & P2P',
    // changes: the counter starter replaced with a lit, rotating Three.js mesh and OrbitControls
    source: 'npm create vite@latest -- --template vanilla + three',
    open: 'src/main.js',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Hello, Three.js' },
  },
  animejs: {
    label: 'anime.js',
    group: 'Graphics & P2P',
    // changes: the counter starter replaced with a staggered grid animation (anime.js 5 API)
    source: 'npm create vite@latest -- --template vanilla + animejs',
    open: 'src/main.js',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'Hello, anime.js' },
  },
  webtorrent: {
    label: 'WebTorrent',
    group: 'Graphics & P2P',
    // changes: the counter starter replaced with a seed/download UI. WebTorrent runs in the
    // preview page (WebRTC peers, wss:// trackers), not in Node, since the container has no UDP or
    // raw TCP; it imports the package's prebuilt browser bundle so Vite needs no Node polyfills
    source: 'npm create vite@latest -- --template vanilla + webtorrent',
    open: 'src/main.js',
    command: 'npm install && npm run dev',
    test: { port: 5173, expect: 'WebTorrent in the browser' },
  },

  // ------------------------------------------------------------------ docs & tooling
  storybook: {
    label: 'Storybook (React)',
    group: 'Docs & tooling',
    // `--features docs a11y`: the default feature set also adds the Vitest addon, which runs
    // stories in a Playwright-driven browser, and AI agent skills
    source: 'npm create vite@latest -- --template react && npx storybook@latest init --features docs a11y',
    open: 'src/stories/Button.jsx',
    command: 'npm install && npm run storybook',
    test: { port: 6006, expect: 'Configure your project' },
  },
  vitepress: {
    label: 'VitePress',
    group: 'Docs & tooling',
    source: 'npx vitepress init (default theme, TypeScript)',
    open: 'index.md',
    command: 'npm install && npm run docs:dev',
    test: { port: 5173, expect: 'My great project tagline' },
  },
  starlight: {
    label: 'Starlight (Astro docs)',
    group: 'Docs & tooling',
    source: 'npm create astro@latest -- --template starlight',
    open: 'src/content/docs/index.mdx',
    command: 'npm install && npm run dev',
    test: { port: 4321, expect: 'Welcome to Starlight' },
  },
  vitest: {
    label: 'Vitest',
    group: 'Docs & tooling',
    // the test runner in watch mode in the terminal: edit a test or src/counter.js and it reruns.
    // Not the browser UI (`vitest --ui`): it only opens with a per-run token in the URL
    source: 'npm create vite@latest -- --template vanilla, then vitest + happy-dom (vitest.dev/guide)',
    open: 'src/counter.test.js',
    command: 'npm install && npm test',
    server: false,
  },

  // ------------------------------------------------------------------ backend
  express: {
    label: 'Express',
    group: 'Backend & APIs',
    open: 'index.js',
    command: 'npm install && npm start',
    test: { port: 3000, expect: 'Hello from Express' },
  },
  fastify: {
    label: 'Fastify',
    group: 'Backend & APIs',
    source: 'npx fastify-cli generate --esm',
    open: 'routes/root.js',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: '"root":true' },
  },
  hono: {
    label: 'Hono',
    group: 'Backend & APIs',
    source: 'npm create hono@latest -- --template nodejs',
    open: 'src/index.ts',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'Hello Hono!' },
  },
  nest: {
    label: 'NestJS',
    group: 'Backend & APIs',
    source: 'npx @nestjs/cli@latest new --package-manager npm --skip-git',
    open: 'src/app.service.ts',
    command: 'npm install && npm run start:dev',
    test: { port: 3000, expect: 'Hello World!' },
  },
  koa: {
    label: 'Koa',
    group: 'Backend & APIs',
    open: 'index.js',
    command: 'npm install && npm start',
    test: { port: 3000, expect: 'Hello from Koa' },
  },
  strapi: {
    label: 'Strapi',
    group: 'Backend & APIs',
    // changes: SQLite through Node's built-in node:sqlite instead of better-sqlite3, a native addon
    // (config/database.js points Knex's better-sqlite3 client at database/node-sqlite.js; the
    // postgres/mysql settings are gone); the admin panel is bundled with webpack (`--bundler
    // webpack`), because Vite's React plugin needs @swc/core, which has no WebAssembly build;
    // src/admin/webpack.config.js reads the admin router's base from the page URL, because the
    // preview is served under a path prefix; no @strapi/plugin-cloud (Strapi Cloud deploys) and no
    // telemetry project id in package.json
    source: 'npx create-strapi@latest --js --use-npm --skip-db --no-example --no-git-init --no-install',
    open: 'src/index.js',
    command: 'npm install && npm run develop',
    test: { port: 1337, expect: 'Welcome to Strapi!' },
  },
  socketio: {
    label: 'Socket.IO chat',
    group: 'Backend & APIs',
    open: 'index.js',
    command: 'npm install && npm start',
    test: { port: 3000, expect: 'connected as' },
  },

  // ------------------------------------------------------------------ AI
  // Hand-written node:http chat servers that stream the reply to the page. They use Claude when
  // ANTHROPIC_API_KEY is set and otherwise fall back to the framework's own mock model, so they
  // run offline (and in CI) without a key.
  'ai-sdk': {
    label: 'Vercel AI SDK',
    group: 'AI',
    source: 'ai + @ai-sdk/anthropic (ai-sdk.dev/docs), mock model from ai/test',
    open: 'index.js',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'MockLanguageModelV4' },
  },
  langchain: {
    label: 'LangChain',
    group: 'AI',
    source: 'langchain + @langchain/anthropic (docs.langchain.com), FakeListChatModel from @langchain/core',
    open: 'index.js',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'FakeListChatModel' },
  },

  // ------------------------------------------------------------------ databases
  // All three run on node:sqlite (SQLite compiled to WebAssembly). Native drivers such as
  // better-sqlite3 can't load in the container. Each keeps its database file in the project
  // folder, so it shows up in the file tree.
  prisma: {
    label: 'Prisma (node:sqlite)',
    group: 'Databases',
    source: 'npx prisma init --datasource-provider sqlite, then a small node:http todo API',
    // Changes: the Rust-free `prisma-client` generator with the `prisma-adapter-sqlite` driver
    // adapter (node:sqlite) instead of the documented @prisma/adapter-better-sqlite3. `prisma
    // generate` runs on WebAssembly (it prints a harmless "failed to detect libssl" warning),
    // but `prisma migrate` / `db push` need the native schema engine, so the migration in
    // prisma/migrations was made with `prisma migrate dev` outside the container, and
    // src/migrate.ts applies it with node:sqlite at startup (recorded in `_prisma_migrations`,
    // like `prisma migrate deploy`). The server runs with Node's built-in type stripping.
    open: 'src/server.ts',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'Try Prisma in the browser' },
  },
  typeorm: {
    label: 'TypeORM (node:sqlite)',
    group: 'Databases',
    source: 'npx typeorm init --database better-sqlite3 --module esm, then a small node:http todo API',
    // Changes: TypeORM's better-sqlite3 driver gets `driver:` src/node-sqlite-driver.ts, a small
    // better-sqlite3-compatible wrapper around node:sqlite (better-sqlite3 is only an optional
    // peer, so npm doesn't install it). tsx replaces `node --loader ts-node/esm` (loader hooks
    // aren't supported). tsx/esbuild runs the legacy decorators but doesn't emit
    // `design:type` metadata, so the entity spells out its column types.
    open: 'src/entities/Todo.ts',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'Try TypeORM in the browser' },
  },
  mongoose: {
    label: 'Mongoose (node:sqlite)',
    group: 'Databases',
    source: 'hand-written: Mongoose + node:http todo API, with the demo-only mongo-lite server',
    // There is no mongod in the browser: index.js starts mongo-lite/server.js, a ~300-line
    // MongoDB wire-protocol server (OP_MSG + the OP_QUERY handshake, basic CRUD commands) that
    // stores documents as Extended JSON in node:sqlite, on an in-container TCP port. Demo only.
    open: 'index.js',
    command: 'npm install && npm start',
    test: { port: 3000, expect: 'Try Mongoose in the browser' },
  },

  // ------------------------------------------------------------------ Node.js
  typescript: {
    label: 'TypeScript (tsx)',
    group: 'Node.js',
    open: 'src/server.ts',
    command: 'npm install && npm run dev',
    test: { port: 3000, expect: 'Hello from TypeScript' },
  },
  node: {
    label: 'Plain Node.js',
    group: 'Node.js',
    open: 'index.mjs',
    command: 'node index.mjs',
    server: false,
  },

  // ------------------------------------------------------------------ Python
  django: {
    language: 'python',
    label: 'Django',
    group: 'Python',
    open: 'expenses/views.py',
    command: 'pip install -r requirements.txt && python manage.py migrate && python manage.py runserver',
    test: { port: 8000, expect: 'Night train to Vienna' },
  },
  flask: {
    language: 'python',
    label: 'Flask',
    group: 'Python',
    open: 'app.py',
    command: 'pip install -r requirements.txt && python app.py',
    test: { port: 5000, expect: 'Hello from Flask' },
  },
  fastapi: {
    language: 'python',
    label: 'FastAPI',
    group: 'Python',
    open: 'main.py',
    command: 'pip install -r requirements.txt && uvicorn main:app --port 8000',
    test: { port: 8000, expect: 'Plant shelf' },
  },
  streamlit: {
    language: 'python',
    label: 'Streamlit',
    group: 'Python',
    open: 'app.py',
    command: 'pip install -r requirements.txt && streamlit run app.py',
    test: { port: 8501, expect: 'Palmer penguins' },
  },
  matplotlib: {
    language: 'python',
    label: 'pandas + Matplotlib',
    group: 'Python',
    open: 'analyze.py',
    command: 'pip install -r requirements.txt && python analyze.py && python -m http.server -d site',
    test: { port: 8000, expect: 'Mauna Loa' },
  },
  pytest: {
    language: 'python',
    label: 'pytest',
    group: 'Python',
    open: 'tests/test_cart.py',
    command: 'pip install -r requirements.txt && pytest',
    server: false,
    test: { expect: '11 passed' },
  },
  python: {
    language: 'python',
    label: 'Plain Python',
    group: 'Python',
    open: 'main.py',
    command: 'python main.py',
    server: false,
    test: { expect: '8 books' },
  },

  // ------------------------------------------------------------------ Ruby
  sinatra: {
    language: 'ruby',
    label: 'Sinatra',
    group: 'Ruby',
    open: 'app.rb',
    command: 'bundle install && bundle exec ruby app.rb',
    test: { port: 4567, expect: 'Hello from Sinatra' },
  },
  roda: {
    language: 'ruby',
    label: 'Roda',
    group: 'Ruby',
    open: 'app.rb',
    command: 'bundle install && bundle exec rackup -p 9292',
    test: { port: 9292, expect: 'Roda todos' },
  },
  rack: {
    language: 'ruby',
    label: 'Rack',
    group: 'Ruby',
    open: 'app.rb',
    command: 'bundle install && bundle exec rackup -p 9292',
    test: { port: 9292, expect: 'Rack guestbook' },
  },
  rspec: {
    language: 'ruby',
    label: 'RSpec',
    group: 'Ruby',
    open: 'spec/shopping_cart_spec.rb',
    command: 'bundle install && bundle exec rspec',
    server: false,
    test: { expect: '5 examples, 0 failures' },
  },
  ruby: {
    language: 'ruby',
    label: 'Plain Ruby',
    group: 'Ruby',
    open: 'main.rb',
    command: 'ruby main.rb',
    server: false,
    test: { expect: 'Total value: 84.50' },
  },

  // ------------------------------------------------------------------ PHP
  laravel: {
    language: 'php',
    label: 'Laravel',
    group: 'PHP',
    source: 'composer create-project laravel/laravel',
    open: 'routes/web.php',
    command: 'composer install && php artisan serve',
    test: { port: 8000, expect: 'No notes yet.' },
  },
  symfony: {
    language: 'php',
    label: 'Symfony',
    group: 'PHP',
    source: 'composer create-project symfony/skeleton',
    open: 'src/Controller/TodoController.php',
    command: 'composer install && php -S 0.0.0.0:8000 -t public',
    test: { port: 8000, expect: 'Nothing to do yet.' },
  },
  wordpress: {
    language: 'php',
    label: 'WordPress',
    group: 'PHP',
    source: 'composer require roots/wordpress',
    open: 'wp-config.php',
    command: 'composer install && php -S 0.0.0.0:8000 -t wordpress',
    test: { port: 8000, expect: 'Hello world!' },
  },
  php: {
    language: 'php',
    label: 'PHP + SQLite',
    group: 'PHP',
    open: 'index.php',
    command: 'php -S localhost:8000',
    test: { port: 8000, expect: 'Guestbook' },
  },
  slim: {
    language: 'php',
    label: 'Slim',
    group: 'PHP',
    source: 'composer require slim/slim slim/psr7',
    open: 'public/index.php',
    command: 'composer install && php -S 0.0.0.0:8000 -t public',
    test: { port: 8000, expect: 'Hello, world!' },
  },
  phpunit: {
    language: 'php',
    label: 'PHPUnit',
    group: 'PHP',
    source: 'composer require --dev phpunit/phpunit',
    open: 'tests/CartTest.php',
    command: 'composer install && vendor/bin/phpunit',
    server: false,
    test: { expect: 'OK (6 tests' },
  },

  // ------------------------------------------------------------------ Java
  'java-http': {
    language: 'java',
    label: 'Java HttpServer',
    group: 'Java',
    open: 'Main.java',
    command: 'java Main.java',
    test: { port: 8080, expect: 'Hello from Java' },
  },
  'java-rest': {
    language: 'java',
    label: 'Java JSON API',
    group: 'Java',
    open: 'Main.java',
    command: 'java Libs.java && java -cp "lib/*" Main.java',
    test: { port: 8080, expect: 'Bookshelf' },
  },
  'java-chat': {
    language: 'java',
    label: 'Java chat (SSE)',
    group: 'Java',
    open: 'Main.java',
    command: 'java Main.java',
    test: { port: 8080, expect: 'Java chat room' },
  },
  'java-markdown': {
    language: 'java',
    label: 'Java Markdown site',
    group: 'Java',
    open: 'content/index.md',
    command: 'java Libs.java && java -cp "lib/*" Main.java',
    test: { port: 8080, expect: 'Field notes' },
  },
  java: {
    language: 'java',
    label: 'Plain Java',
    group: 'Java',
    open: 'Main.java',
    command: 'java Main.java',
    server: false,
  },
};

/**
 * Turn a packed template (`{ 'dir/file': 'text' | { base64 } }`, written by
 * scripts/pack-templates.mjs) into a FileSystemTree.
 */
export function unpackTemplate(packed) {
  const root = {};
  for (const [p, contents] of Object.entries(packed)) {
    const parts = p.split('/');
    let dir = root;
    for (const seg of parts.slice(0, -1)) dir = (dir[seg] ??= { directory: {} }).directory;
    const name = parts.at(-1) === '_gitignore' ? '.gitignore' : parts.at(-1);
    dir[name] = { file: { contents: typeof contents === 'string' ? contents : Uint8Array.from(atob(contents.base64), (c) => c.charCodeAt(0)) } };
  }
  return root;
}

/** Fetch templates/<key>.json (relative to `base`, default: the page) as a FileSystemTree. */
export async function fetchTemplate(key, base = location.href) {
  const res = await fetch(new URL(`templates/${key}.json`, base));
  if (!res.ok) throw new Error(`template "${key}": HTTP ${res.status}`);
  return unpackTemplate(await res.json());
}
