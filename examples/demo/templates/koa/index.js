const Koa = require('koa');
const Router = require('@koa/router');

const app = new Koa();
const router = new Router();

app.use(async (ctx, next) => {
  const start = Date.now();
  await next();
  ctx.set('X-Response-Time', `${Date.now() - start}ms`);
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
