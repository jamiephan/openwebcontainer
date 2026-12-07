# LangChain chat

A tiny chat page served by `node:http` on port 3000. `index.js` runs a prompt template -> chat model -> output parser chain (`@langchain/anthropic`) and
streams the reply to the browser token by token.

```
npm install
npm run dev
```

## Using Claude

Without an API key the server uses LangChain's `FakeListChatModel` (from `@langchain/core/utils/testing`), which streams a canned reply, so the
demo works offline. To talk to Claude (`claude-opus-5-5`), stop the server with Ctrl+C and start
it again with your key in the environment:

```
export ANTHROPIC_API_KEY=sk-ant-...
npm run dev
```

The page shows which model is active. The key is read from `process.env` only; don't commit it.
Get one at https://platform.claude.com/settings/keys.

In OpenWebContainer, the container's `fetch` sends outbound requests through the owc-proxy (`/__owc/proxy`),
so the call to `api.anthropic.com` works from the browser. The proxy sees the request, key included,
so only use one you trust.
