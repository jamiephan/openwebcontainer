import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { Todo } from './entities/Todo.js';
import Database from './node-sqlite-driver.js';

export const AppDataSource = new DataSource({
  type: 'better-sqlite3',
  driver: Database, // node:sqlite instead of the native better-sqlite3 package
  database: 'database.sqlite',
  synchronize: true, // creates/updates tables from the entities; use migrations in production
  logging: false,
  entities: [Todo],
});
