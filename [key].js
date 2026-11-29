import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer } from '../../lib/server.js';
import { secretOk } from '../../lib/access.js';

// The connector URL is  https://<your-app>.vercel.app/api/mcp/<MCP_SECRET>
// A wrong secret gets a plain 404, so the endpoint does not even look like an MCP server.
export default async function handler(req, res) {
  if (!secretOk(req.query.key)) return res.status(404).json({ error: 'Not found' });

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  }

  const server = buildServer(process.env.MCP_ACTOR || 'claude');
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
