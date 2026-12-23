# TypeORM todos (node:sqlite)

A small todo API built with [TypeORM](https://typeorm.io/), served by `node:http`:

- `GET /` lists the todos as HTML.
- `GET/POST /api/todos` and `GET/PATCH/DELETE /api/todos/:id` are the JSON API.

Run it with `npm install && npm run dev`. The data lives in `database.sqlite`, and
`synchronize: true` creates the table from the `Todo` entity.

## How it runs in the browser

- **Database:** TypeORM's `better-sqlite3` driver normally loads the native `better-sqlite3`
  package, which can't run here. `src/data-source.ts` passes `driver:` a small
  better-sqlite3-compatible wrapper around Node's built-in `node:sqlite`
  ([`src/node-sqlite-driver.ts`](src/node-sqlite-driver.ts)) instead.
- **TypeScript:** `tsx` runs the decorators, but it doesn't emit `design:type` metadata, so the
  entity spells out its column types (`@Column('text')`). `npm run typecheck` runs `tsc`.
