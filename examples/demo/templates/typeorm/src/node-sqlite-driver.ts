// A tiny better-sqlite3-compatible wrapper around Node's built-in `node:sqlite`, passed to
// TypeORM's "better-sqlite3" driver as `driver`. It covers only what TypeORM calls (see
// typeorm/driver/better-sqlite3), plus exec/get/transaction for your own code. Native
// better-sqlite3 can't load in the browser, node:sqlite can (SQLite compiled to WebAssembly).
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

interface Options {
  readonly?: boolean;
  fileMustExist?: boolean;
  timeout?: number;
}

class Statement {
  readonly reader: boolean;
  #stmt: StatementSync;

  constructor(stmt: StatementSync) {
    this.#stmt = stmt;
    this.reader = stmt.columns().length > 0; // true when the statement returns rows
  }

  all(...params: SQLInputValue[]) {
    return this.#stmt.all(...params);
  }

  get(...params: SQLInputValue[]) {
    return this.#stmt.get(...params);
  }

  run(...params: SQLInputValue[]) {
    return this.#stmt.run(...params);
  }
}

export default class Database {
  #db: DatabaseSync;

  constructor(filename: string, { readonly = false, fileMustExist = false, timeout = 5000 }: Options = {}) {
    this.#db = new DatabaseSync(filename, { readOnly: readonly, timeout, open: true });
    if (fileMustExist && filename !== ':memory:') this.#db.prepare('PRAGMA schema_version').get(); // throws if unreadable
  }

  prepare(sql: string) {
    return new Statement(this.#db.prepare(sql));
  }

  exec(sql: string) {
    this.#db.exec(sql);
    return this;
  }

  /** `db.pragma('table_info(todo)')` → rows; with `{ simple: true }` → the first value. */
  pragma(source: string, { simple = false } = {}) {
    const rows = this.#db.prepare(`PRAGMA ${source}`).all();
    return simple ? Object.values(rows[0] ?? {})[0] : rows;
  }

  transaction<A extends unknown[], R>(fn: (...args: A) => R) {
    return (...args: A): R => {
      this.#db.exec('BEGIN');
      try {
        const result = fn(...args);
        this.#db.exec('COMMIT');
        return result;
      } catch (err) {
        this.#db.exec('ROLLBACK');
        throw err;
      }
    };
  }

  close() {
    this.#db.close();
    return this;
  }
}
