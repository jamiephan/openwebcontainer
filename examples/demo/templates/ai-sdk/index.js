import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { anthropic } from '@ai-sdk/anthropic';
import { simulateReadableStream, streamText } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

const hasKey = Boolean(process.env.ANTHROPIC_API_KEY);

// With ANTHROPIC_API_KEY set, talk to Claude. Without one, use the AI SDK's mock model so the
// demo works offline: it streams a canned reply word by word, just like a real model would.
const MOCK_REPLY =
  "Hi! I'm the AI SDK's MockLanguageModelV4, so this reply is canned. " +
  'To chat with Claude, stop the server (Ctrl+C) and run: ' +
  'export ANTHROPIC_API_KEY=sk-ant-... && npm run dev';

const model = hasKey
  ? anthropic('claude-opus-5-5')
  : new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunkDelayInMs: 40,
          chunks: [
            { type: 'text-start', id: 't' },
            ...MOCK_REPLY.split(/(?<= )/).map((delta) => ({ type: 'text-delta', id: 't', delta })),
            { type: 'text-end', id: 't' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
                outputTokens: { total: 0, text: 0, reasoning: undefined },
              },
            },
          ],
        }),
      }),
    });
const modelName = hasKey ? 'Claude (claude-opus-5-5)' : 'MockLanguageModelV4 (no API key)';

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
    const result = streamText({
      model,
      instructions: 'You are a friendly assistant in a small demo app. Keep answers short.',
      messages,
      onError: ({ error }) => console.error(error.message),
    });
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
    // fullStream carries text deltas and errors (textStream drops errors), so a bad key shows up in the chat.
    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') res.write(part.text);
      else if (part.type === 'error') res.write(`\n[error] ${part.error?.message ?? part.error}`);
    }
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page);
}).listen(3000, () => console.log(`AI SDK chat on http://localhost:3000 using ${modelName}`));
