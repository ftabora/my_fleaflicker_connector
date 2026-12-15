#!/usr/bin/env node
/**
 * Remote mode: an HTTPS MCP server (Streamable HTTP) for Perplexity custom remote connectors and Claude custom
 * connectors (claude.ai web, desktop and mobile). It supports two ways to authenticate, and can run either or both:
 *
 * Personal mode (one user, API key). Simplest; recommended for a connector only you use.
 *   PERSONAL_API_KEY    random string of 24+ characters; enter it as the connector's API key
 *   FLEAFLICKER_EMAIL   the email on your Fleaflicker account (or FLEAFLICKER_USER_ID)
 *   FLEAFLICKER_LEAGUE_ID  optional default league
 *
 * Shared mode (OAuth sign-in page, each person links their own Fleaflicker account).
 *   TOKEN_SECRET        random string of 32+ characters, e.g. `openssl rand -hex 32`
 *   ACCESS_CODE         optional code people must enter on the sign-in page
 *   ALLOWED_EMAILS      optional comma-separated Fleaflicker emails allowed to link
 *
 * Both:
 *   PUBLIC_URL          https://your-host.example.com (the MCP URL is PUBLIC_URL/mcp). On Render,
 *                       RENDER_EXTERNAL_URL is used when PUBLIC_URL is not set.
 *   PORT                listen port (default 3000)
 */
import express, { type RequestHandler } from 'express';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { FleaflickerOAuthProvider, safeEqual } from './auth.js';
import { createServer, SERVER_VERSION } from './tools.js';
import type { LinkedAccount } from './context.js';

const PORT = Number(process.env.PORT ?? 3000);
const PUBLIC_URL = new URL(process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`);
const MCP_URL = new URL('/mcp', PUBLIC_URL);
const SCOPES = ['fleaflicker:read'];

// ---- Personal mode settings ----
const personalKey = process.env.PERSONAL_API_KEY?.trim() || undefined;
const personalAccount: LinkedAccount = {
  email: process.env.FLEAFLICKER_EMAIL?.trim() || undefined,
  userId: process.env.FLEAFLICKER_USER_ID ? Number(process.env.FLEAFLICKER_USER_ID) : undefined,
  defaultLeagueId: process.env.FLEAFLICKER_LEAGUE_ID ? Number(process.env.FLEAFLICKER_LEAGUE_ID) : undefined
};
if (personalKey) {
  if (personalKey.length < 24) {
    console.error('PERSONAL_API_KEY must be at least 24 characters (e.g. `openssl rand -hex 32`).');
    process.exit(1);
  }
  if (!personalAccount.email && !personalAccount.userId) {
    console.error('Personal mode needs FLEAFLICKER_EMAIL (or FLEAFLICKER_USER_ID) as well as PERSONAL_API_KEY.');
    process.exit(1);
  }
}

// ---- Shared (OAuth) mode settings ----
const tokenSecret = process.env.TOKEN_SECRET ?? '';
if (tokenSecret && tokenSecret.length < 32) {
  console.error('TOKEN_SECRET must be at least 32 characters (e.g. `openssl rand -hex 32`).');
  process.exit(1);
}
if (!personalKey && !tokenSecret) {
  console.error('Set PERSONAL_API_KEY and FLEAFLICKER_EMAIL (personal mode), TOKEN_SECRET (OAuth mode), or both.');
  process.exit(1);
}

const provider = tokenSecret
  ? new FleaflickerOAuthProvider({
      secret: tokenSecret,
      mcpUrl: MCP_URL,
      accessCode: process.env.ACCESS_CODE || undefined,
      allowedEmails: process.env.ALLOWED_EMAILS
        ? new Set(process.env.ALLOWED_EMAILS.split(',').map(e => e.trim().toLowerCase()).filter(Boolean))
        : undefined
    })
  : undefined;

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // hosts like Render, Fly and Railway sit behind one proxy

if (provider) {
  // /.well-known/oauth-authorization-server, /.well-known/oauth-protected-resource/mcp,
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
}

app.get('/', (_req, res) => {
  res.type('text/plain').send(`Fleaflicker MCP server ${SERVER_VERSION}. Add ${MCP_URL.href} as a custom connector.`);
});
app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

/** The API key from "Authorization: Bearer <key>", a bare "Authorization: <key>", or "X-API-Key: <key>". */
function presentedKey(req: express.Request): string | undefined {
  const auth = req.headers.authorization?.trim();
  if (auth) {
    const [scheme, value] = auth.split(/\s+/, 2);
    if (value && /^bearer$/i.test(scheme)) return value;
    if (!value) return scheme;
  }
  const header = req.headers['x-api-key'];
  return typeof header === 'string' ? header.trim() : undefined;
}

const oauthBearer = provider
  ? requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(MCP_URL) })
  : undefined;

/** Accept the personal API key, else an OAuth access token. */
const authenticate: RequestHandler = (req, res, next) => {
  if (personalKey) {
    const key = presentedKey(req);
    if (key && safeEqual(key, personalKey)) {
      req.auth = {
        token: 'personal-api-key',
        clientId: 'personal',
        scopes: SCOPES,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        extra: { personal: true }
      };
      next();
      return;
    }
  }
  if (oauthBearer) {
    oauthBearer(req, res, next);
    return;
  }
  res.status(401).set('WWW-Authenticate', 'Bearer error="invalid_token"').json({
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Missing or wrong API key' },
    id: null
  });
};

function accountFor(req: express.Request): LinkedAccount | undefined {
  if (req.auth?.extra?.personal === true) return personalAccount;
  const email = req.auth?.extra?.email;
  return typeof email === 'string' ? { email } : undefined;
}

// Stateless Streamable HTTP: a fresh MCP server per request, bound to the caller's Fleaflicker account.
app.post('/mcp', authenticate, express.json({ limit: '1mb' }), async (req, res) => {
  const account = accountFor(req);
  if (!account) {
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Not signed in' }, id: null });
    return;
  }
  const server = createServer(account);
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

const methodNotAllowed: RequestHandler = (_req, res) => {
  res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
};
app.get('/mcp', authenticate, methodNotAllowed);
app.delete('/mcp', authenticate, methodNotAllowed);

app.listen(PORT, () => {
  const modes = [personalKey && 'personal API key', provider && 'OAuth sign-in'].filter(Boolean).join(' + ');
  console.log(`Fleaflicker MCP server listening on port ${PORT} (${modes}); MCP endpoint ${MCP_URL.href}`);
});
