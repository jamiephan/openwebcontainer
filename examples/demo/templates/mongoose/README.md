# Mongoose todos (on mongo-lite)

A small todo API built with [Mongoose](https://mongoosejs.com/), served by `node:http`:

- `GET /` lists the todos as HTML.
- `GET/POST /api/todos` and `GET/PATCH/DELETE /api/todos/:id` are the JSON API.

Run it with `npm install && npm start`.

## mongo-lite is not MongoDB

There is no `mongod` in the browser. So `index.js` first starts **mongo-lite**
([`mongo-lite/server.js`](mongo-lite/server.js)) on `127.0.0.1:27017`. mongo-lite is a tiny,
**demo-only** server that speaks just enough of the MongoDB wire protocol for Mongoose's basic
CRUD. It stores each collection as JSON documents in a `node:sqlite` table, in `mongo-lite.sqlite`.

It is not MongoDB, and it is not meant for real data. Filters are evaluated in JavaScript over
every document. It supports only basic query and update operators, and it has no
authentication, transactions, replication or real indexes (unique indexes are checked by a
scan). Commands it doesn't know, such as `distinct`, fail with `CommandNotFound`.

To use a real MongoDB instead, set `MONGODB_URI` (mongo-lite then doesn't start):

```sh
MONGODB_URI=mongodb://localhost:27017/demo npm start
```
