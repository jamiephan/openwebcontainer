# Prisma todos (node:sqlite)

A small todo API built with [Prisma ORM](https://www.prisma.io/) 7, served by `node:http`:

- `GET /` lists the todos as HTML.
- `GET/POST /api/todos` and `GET/PATCH/DELETE /api/todos/:id` are the JSON API.

Run it with `npm install && npm run dev`. The data lives in `dev.db`.

## How it runs in the browser

- **Client:** the Rust-free `prisma-client` generator. Queries are compiled by WebAssembly and
  run through the [`prisma-adapter-sqlite`](https://www.npmjs.com/package/prisma-adapter-sqlite)
  driver adapter, which uses Node's built-in `node:sqlite`. `npm run dev` runs `prisma generate`
  first, then starts `src/server.ts` with Node's built-in type stripping.
- **Migrations:** `prisma migrate` and `prisma db push` need Prisma's native schema engine, which
  can't run here. So `src/migrate.ts` applies the SQL files in `prisma/migrations` at startup,
  and records them in `_prisma_migrations` like `prisma migrate deploy` does. To change the
  schema, edit `prisma/schema.prisma`, run `npx prisma migrate dev --name <change>` on a machine
  with Node.js, and copy the new `prisma/migrations/<timestamp>_<change>/` folder here.
