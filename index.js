import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer } from './tools.js';
import { secretOk } from './access.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

// Plain page so you can confirm the deployment is alive.
app.get('/', (req, res) => res.type('text').send('Kingdom Trader admin connector is running.'));

// Connector URL:  https://<your-app>.vercel.app/api/mcp/<MCP_SECRET>
// A wrong secret gets a plain 404 so the endpoint does not look like an MCP server.
async function mcp(req, res) {
  if (!secretOk(req.params.key)) return res.status(404).json({ error: 'Not found' });

  if (req.method !== 'POST') {
    res.set('Allow', 'POST');
    return res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  }

  const server = buildServer(process.env.MCP_ACTOR || 'claude');
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

app.all(['/api/mcp/:key', '/mcp/:key'], (req, res) =>
  mcp(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ error: 'Server error' });
  })
);

// Local testing only; on Vercel the app is exported and Vercel runs it.
if (!process.env.VERCEL) app.listen(process.env.PORT || 3000);

export default app;
