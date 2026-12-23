// Entry point of the `java` and `javac` commands. Runs in the container, as a Node.js program.
import path from 'node:path';
import { track } from 'owc:host';
import { java } from './java.js';
import { javac } from './javac.js';

/** javac's exit code for wrong usage. */
const USAGE = 2;

const command = path.basename(process.argv[1]);
const main = command === 'javac' ? javac : java;
track(
  main(process.argv.slice(2)).then(
    (code) => {
      if (code !== undefined) process.exit(code);
    },
    (e) => {
      // Errors made by this package are for the user; anything else is a bug and shows where.
      console.error(e?.usage ? `${e.message}` : `${command}: ${e?.stack ?? e}`);
      process.exit(e?.usage ? (command === 'javac' ? USAGE : 1) : 1);
    },
  ),
);
