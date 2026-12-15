#!/usr/bin/env node
/**
 * Remote mode: an HTTPS MCP server (Streamable HTTP) with OAuth sign-in, for Claude custom connectors
 * (claude.ai, Claude Desktop and mobile) and Perplexity custom remote connectors.
 *
 * Environment:
 *   PUBLIC_URL          https://your-host.example.com   (required in production; the MCP URL is PUBLIC_URL/mcp)
 *   TOKEN_SECRET        long random string, e.g. `openssl rand -hex 32` (required)
 *   PORT                listen port (default 3000)
 *   ACCESS_CODE         optional code people must enter on the sign-in page
 *   ALLOWED_EMAILS      optional comma-separated Fleaflicker emails allowed to link
 */
import express from 'express';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { FleaflickerOAuthProvider } from './auth.js';
import { createServer, SERVER_VERSION } from './tools.js';

const PORT = Number(process.env.PORT ?? 3000);
const PUBLIC_URL = new URL(process.env.PUBLIC_URL ?? `http://localhost:${PORT}`);
const MCP_URL = new URL('/mcp', PUBLIC_URL);
const SCOPES = ['fleaflicker:read'];

const secret = process.env.TOKEN_SECRET ?? '';
if (secret.length < 32) {
  console.error('Set TOKEN_SECRET to a random string of at least 32 characters (e.g. `openssl rand -hex 32`).');
  process.exit(1);
}

const allowedEmails = process.env.ALLOWED_EMAILS
  ? new Set(process.env.ALLOWED_EMAILS.split(',').map(e => e.trim().toLowerCase()).filter(Boolean))
  : undefined;

const provider = new FleaflickerOAuthProvider({
  secret,
  mcpUrl: MCP_URL,
  accessCode: process.env.ACCESS_CODE || undefined,
  allowedEmails
});

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // hosts like Render, Fly and Railway sit behind one proxy

// OAuth: /.well-known/oauth-authorization-server, /.well-known/oauth-protected-resource/mcp,
// /authorize, /token, /register, /revoke
app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: PUBLIC_URL,
    resourceServerUrl: MCP_URL,
    scopesSupported: SCOPES,
    resourceName: 'Fleaflicker'
  })
);
app.use(provider.loginRouter());

// Some clients look for protected-resource metadata at the root as well as the path-specific URL.
app.get('/.well-known/oauth-protected-resource', (_req, res) => {
  res.json({
    resource: MCP_URL.href,
    authorization_servers: [PUBLIC_URL.href],
    scopes_supported: SCOPES,
    resource_name: 'Fleaflicker'
  });
});

app.get('/', (_req, res) => {
  res.type('text/plain').send(`Fleaflicker MCP server ${SERVER_VERSION}. Add ${MCP_URL.href} as a custom connector.`);
});
app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

const bearer = requireBearerAuth({
  verifier: provider,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(MCP_URL)
});

// Stateless Streamable HTTP: a fresh MCP server per request, bound to the signed-in account.
app.post('/mcp', bearer, express.json({ limit: '1mb' }), async (req, res) => {
  const email = req.auth?.extra?.email;
  if (typeof email !== 'string') {
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Not signed in' }, id: null });
    return;
  }
  const server = createServer({ email });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('MCP request failed', err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
});

const methodNotAllowed: express.RequestHandler = (_req, res) => {
  res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
};
app.get('/mcp', bearer, methodNotAllowed);
app.delete('/mcp', bearer, methodNotAllowed);

app.listen(PORT, () => {
  console.log(`Fleaflicker MCP server listening on port ${PORT}; MCP endpoint ${MCP_URL.href}`);
});
