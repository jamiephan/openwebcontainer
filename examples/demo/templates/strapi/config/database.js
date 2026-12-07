const path = require('path');

// The container cannot load better-sqlite3 (a native addon), so Knex's better-sqlite3 client is
// pointed at a small wrapper around Node's built-in node:sqlite (database/node-sqlite.js).
const knexClient = require.resolve('knex/lib/dialects/better-sqlite3', {
  paths: [path.dirname(require.resolve('@strapi/database'))],
});
require(knexClient).prototype._driver = () => require('../database/node-sqlite');

module.exports = ({ env }) => ({
  connection: {
    client: 'sqlite',
    connection: {
      filename: path.join(__dirname, '..', env('DATABASE_FILENAME', '.tmp/data.db')),
    },
    useNullAsDefault: true,
    acquireConnectionTimeout: env.int('DATABASE_CONNECTION_TIMEOUT', 60000),
  },
});
