import { createServer } from 'node:http';
import { greet, type Greeting } from './greet';

const server = createServer((_req, res) => {
  const g: Greeting = greet('TypeScript');
  res.setHeader('content-type', 'text/html');
  res.end(`<h1>${g.message}</h1><p>at ${g.at.toISOString()} — edit src/*.ts and tsx restarts the server</p>`);
});

server.listen(3000, () => console.log('listening on http://localhost:3000'));
