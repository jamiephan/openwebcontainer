'use strict';

// The part of the better-sqlite3 API that Knex's better-sqlite3 client uses, on top of Node's
// built-in node:sqlite. better-sqlite3 itself is a native addon, which cannot load here.
const { DatabaseSync } = require('node:sqlite');

// better-sqlite3 takes bindings as arguments or as one array
const params = (args) => [].concat(...args);

class Statement {
  constructor(statement) {
    this.statement = statement;
    // whether the statement returns rows (SELECT, PRAGMA, ... RETURNING)
    this.reader = statement.columns().length > 0;
  }

  safeIntegers(toggle = true) {
    this.statement.setReadBigInts(toggle);
    return this;
  }

  all(...args) {
    return this.statement.all(...params(args));
  }

  get(...args) {
    return this.statement.get(...params(args));
  }

  run(...args) {
    return this.statement.run(...params(args));
  }
}

class Database {
  constructor(filename, { readonly = false } = {}) {
    this.db = new DatabaseSync(filename, { readOnly: readonly });
    this.safeIntegers = false;
  }

  defaultSafeIntegers(toggle = true) {
    this.safeIntegers = toggle;
    return this;
  }

  prepare(sql) {
    const statement = new Statement(this.db.prepare(sql));
    return this.safeIntegers ? statement.safeIntegers() : statement;
  }

  exec(sql) {
    this.db.exec(sql);
    return this;
  }

  close() {
    this.db.close();
    return this;
  }
}

module.exports = Database;
