import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { initChatModel } from 'langchain';
import { ChatPromptTemplate, MessagesPlaceholder } from '@langchain/core/prompts';
import { StringOutputParser } from '@langchain/core/output_parsers';
import { FakeListChatModel } from '@langchain/core/utils/testing';

const hasKey = Boolean(process.env.ANTHROPIC_API_KEY);

// With ANTHROPIC_API_KEY set, talk to Claude through @langchain/anthropic. Without one, use
// LangChain's FakeListChatModel so the demo works offline: it streams a canned reply.
const model = hasKey
  ? await initChatModel('claude-opus-5-5', { modelProvider: 'anthropic' })
  : new FakeListChatModel({
      sleep: 15,
      responses: [
        "Hi! I'm LangChain's FakeListChatModel, so this reply is canned. " +
          'To chat with Claude, stop the server (Ctrl+C) and run: ' +
          'export ANTHROPIC_API_KEY=sk-ant-... && npm run dev',
      ],
    });
const modelName = hasKey ? 'Claude (claude-opus-5-5)' : 'FakeListChatModel (no API key)';

// prompt template -> chat model -> output parser, composed with LCEL's .pipe().
const prompt = ChatPromptTemplate.fromMessages([
  ['system', 'You are a friendly assistant in a small demo app. Keep answers short.'],
  new MessagesPlaceholder('messages'),
]);
const chain = prompt.pipe(model).pipe(new StringOutputParser());

const page = readFileSync(new URL('./index.html', import.meta.url), 'utf8').replace('%MODEL%', modelName);

async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return JSON.parse(body || '{}');
}

createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/api/chat') {
    // messages: [{ role: 'user' | 'assistant', content: string }, ...]
    const { messages = [] } = await readJson(req);
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
    try {
      for await (const token of await chain.stream({ messages })) res.write(token);
    } catch (err) {
      console.error(err.message);
      res.write(`\n[error] ${err.message}`);
    }
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page);
}).listen(3000, () => console.log(`LangChain chat on http://localhost:3000 using ${modelName}`));
