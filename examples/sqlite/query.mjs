// Runs inside the container: `node query.mjs` reads one SQL statement from stdin, runs it with
// node:sqlite against shop.db (a real file in the container's file system) and prints the result
// as JSON. The first run creates and seeds the database.
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('shop.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    price REAL NOT NULL,
    stock INTEGER NOT NULL DEFAULT 0
  );
`);
if (db.prepare('SELECT count(*) AS n FROM products').get().n === 0) {
  const insert = db.prepare('INSERT INTO products (name, category, price, stock) VALUES (?, ?, ?, ?)');
  for (const row of [
    ['Keyboard', 'hardware', 49.9, 12],
    ['Mouse', 'hardware', 19.5, 40],
    ['Monitor', 'hardware', 189, 5],
    ['Text editor', 'software', 0, 999],
    ['Backup service', 'software', 4.99, 999],
    ['USB-C cable', 'accessories', 9.9, 120],
  ]) insert.run(...row);
}

let sql = '';
for await (const chunk of process.stdin) sql += chunk;

const stmt = db.prepare(sql);
const result = stmt.columns().length
  ? { columns: stmt.columns().map((c) => c.name), rows: stmt.all() }
  : { changes: Number(stmt.run().changes) };
console.log(JSON.stringify(result));
