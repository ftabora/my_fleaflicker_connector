/**
 * A small, stateless OAuth 2.1 authorization server for the remote connector.
 *
 * Claude and Perplexity both connect to remote MCP servers with OAuth: they discover this server
 * through /.well-known metadata, register themselves (Dynamic Client Registration), send the user to
 * /authorize, and exchange the code for tokens with PKCE.
 *
 * Fleaflicker has no OAuth or third-party sign-in, so the "sign in" page here links a Fleaflicker
 * account by its email address (the key Fleaflicker's public API accepts) and checks that the
 * account has leagues. An optional access code and email allow-list keep strangers off your server.
 *
 * Nothing is stored in a database: client IDs, authorization codes and tokens are HMAC-signed with
 * TOKEN_SECRET. Single-use codes and rotated refresh tokens are tracked in memory, which is right for
 * one instance; changing TOKEN_SECRET signs everyone out.
 */
import crypto from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { findLeagues } from './context.js';
import { FleaflickerError } from './fleaflicker.js';

const now = () => Math.floor(Date.now() / 1000);

/** HMAC-signed, URL-safe tokens: "<kind>.<base64url json>.<base64url mac>". */
export class Signer {
  private readonly key: Buffer;
  constructor(secret: string) {
    this.key = crypto.createHash('sha256').update(secret).digest();
  }
  mac(data: string): string {
    return crypto.createHmac('sha256', this.key).update(data).digest('base64url');
  }
  sign(kind: string, payload: object): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${kind}.${body}.${this.mac(`${kind}.${body}`)}`;
  }
  verify<T extends { exp?: number }>(kind: string, token: string | undefined): T | undefined {
    if (!token) return undefined;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== kind) return undefined;
    const expected = Buffer.from(this.mac(`${parts[0]}.${parts[1]}`));
    const given = Buffer.from(parts[2]);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return undefined;
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as T;
      if (payload.exp !== undefined && payload.exp < now()) return undefined;
      return payload;
    } catch {
      return undefined;
    }
  }
}

/** In-memory set of IDs that expire, for single-use codes and revoked tokens. */
class ExpiringSet {
  private readonly items = new Map<string, number>();
  add(id: string, exp: number) {
    this.items.set(id, exp);
    if (this.items.size > 10_000) this.sweep();
  }
  has(id: string) {
    const exp = this.items.get(id);
    return exp !== undefined && exp >= now();
  }
  private sweep() {
    const t = now();
    for (const [k, exp] of this.items) if (exp < t) this.items.delete(k);
  }
}

interface ClientPayload {
  m: Partial<OAuthClientInformationFull>;
  iat: number;
  exp?: number;
}
interface PendingPayload {
  cid: string;
  ru: string;
  st?: string;
  cc: string;
  sc: string[];
  rs?: string;
  exp: number;
}
interface CodePayload extends Omit<PendingPayload, 'st'> {
  em: string;
  n: string;
}
interface TokenPayload {
  cid: string;
  em: string;
  sc: string[];
  rs?: string;
  exp: number;
  jti: string;
}

export interface AuthOptions {
  secret: string;
  /** Public URL of the MCP endpoint, e.g. https://example.com/mcp */
  mcpUrl: URL;
  /** If set, the sign-in page also asks for this code. */
  accessCode?: string;
  /** If set, only these Fleaflicker emails may link. */
  allowedEmails?: Set<string>;
  accessTokenTtl?: number;
  refreshTokenTtl?: number;
}

const KEPT_CLIENT_FIELDS = [
  'redirect_uris',
  'client_name',
  'client_uri',
  'token_endpoint_auth_method',
  'grant_types',
  'response_types',
  'scope'
] as const;

export class FleaflickerOAuthProvider implements OAuthServerProvider {
  private readonly signer: Signer;
  private readonly usedCodes = new ExpiringSet();
  private readonly revoked = new ExpiringSet();
  private readonly accessTtl: number;
  private readonly refreshTtl: number;

  constructor(private readonly opts: AuthOptions) {
    this.signer = new Signer(opts.secret);
    this.accessTtl = opts.accessTokenTtl ?? 3600;
    this.refreshTtl = opts.refreshTokenTtl ?? 90 * 24 * 3600;
  }

  // ---- Client registration (stateless: the client ID carries its own signed metadata) ----

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: (clientId: string) => {
      const p = this.signer.verify<ClientPayload>('cl', clientId);
      if (!p) return undefined;
      const confidential = p.m.token_endpoint_auth_method !== 'none';
      return {
        ...p.m,
        redirect_uris: p.m.redirect_uris ?? [],
        client_id: clientId,
        client_id_issued_at: p.iat,
        client_secret: confidential ? this.signer.mac(`secret:${clientId}`) : undefined,
        client_secret_expires_at: confidential ? 0 : undefined
      } as OAuthClientInformationFull;
    },
    registerClient: client => {
      const m: Record<string, unknown> = {};
      for (const f of KEPT_CLIENT_FIELDS) if (client[f] !== undefined) m[f] = client[f];
      const clientId = this.signer.sign('cl', { m, iat: now() });
      return this.clientsStore.getClient(clientId) as OAuthClientInformationFull;
    }
  };

  // ---- Authorization: show the "link your Fleaflicker account" page ----

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const pending = this.signer.sign('pa', {
      cid: client.client_id,
      ru: params.redirectUri,
      st: params.state,
      cc: params.codeChallenge,
      sc: params.scopes ?? [],
      rs: params.resource?.href,
      exp: now() + 15 * 60
    } satisfies PendingPayload);
    sendLoginPage(res, {
      pending,
      clientName: client.client_name ?? 'An AI app',
      redirectHost: safeHost(params.redirectUri),
      askAccessCode: Boolean(this.opts.accessCode)
    });
  }

  /** Router for the sign-in form's POST. Mount at the app root. */
  loginRouter(): Router {
    const router = express.Router();
    // Each attempt checks the access code and makes up to 8 Fleaflicker calls, so cap attempts per IP.
    const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });
    router.post('/login', limiter, express.urlencoded({ extended: false, limit: '20kb' }), (req, res) => {
      this.handleLogin(req, res).catch(err => {
        console.error('login failed', err);
        res.status(500).type('text/plain').send('Sign-in failed. Please try again.');
      });
    });
    return router;
  }

  private async handleLogin(req: Request, res: Response) {
    const body = req.body as Record<string, string | undefined>;
    const pending = this.signer.verify<PendingPayload>('pa', body.pending);
    if (!pending) {
      res.status(400).type('text/plain').send('This sign-in link expired. Start the connection again from your AI app.');
      return;
    }
    const client = await this.clientsStore.getClient(pending.cid);
    if (!client) {
      res.status(400).type('text/plain').send('Unknown client.');
      return;
    }

    const page = {
      pending: body.pending as string,
      clientName: client.client_name ?? 'An AI app',
      redirectHost: safeHost(pending.ru),
      askAccessCode: Boolean(this.opts.accessCode)
    };

    if (body.action === 'deny') {
      res.redirect(302, withParams(pending.ru, { error: 'access_denied', state: pending.st }));
      return;
    }

    const email = (body.email ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      sendLoginPage(res, { ...page, error: 'Enter the email address on your Fleaflicker account.', email }, 400);
      return;
    }
    if (this.opts.accessCode && !safeEqual(body.access_code ?? '', this.opts.accessCode)) {
      sendLoginPage(res, { ...page, error: 'That access code is not right.', email }, 403);
      return;
    }
    if (this.opts.allowedEmails && !this.opts.allowedEmails.has(email)) {
      sendLoginPage(res, { ...page, error: 'This email is not allowed on this server.', email }, 403);
      return;
    }

    // Confirm the email belongs to a Fleaflicker account with leagues (this season or last).
    try {
      let leagues = await findLeagues({ email });
      if (leagues.length === 0) leagues = await findLeagues({ email }, undefined, new Date().getUTCFullYear() - 1);
      if (leagues.length === 0) {
        sendLoginPage(
          res,
          { ...page, error: 'No Fleaflicker leagues were found for that email this season or last. Check the address you use to sign in to Fleaflicker.', email },
          404
        );
        return;
      }
    } catch (err) {
      const msg = err instanceof FleaflickerError ? err.message : 'Fleaflicker could not be reached';
      sendLoginPage(res, { ...page, error: `Could not check Fleaflicker right now (${msg}). Try again.`, email }, 502);
      return;
    }

    const code = this.signer.sign('ac', {
      cid: pending.cid,
      ru: pending.ru,
      cc: pending.cc,
      sc: pending.sc,
      rs: pending.rs,
      em: email,
      n: crypto.randomUUID(),
      exp: now() + 5 * 60
    } satisfies CodePayload);
    res.redirect(302, withParams(pending.ru, { code, state: pending.st }));
  }

  // ---- Token endpoint ----

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const code = this.readCode(client, authorizationCode);
    return code.cc;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    const code = this.readCode(client, authorizationCode);
    if (this.usedCodes.has(code.n)) throw new InvalidGrantError('Authorization code was already used');
    if (redirectUri !== undefined && redirectUri !== code.ru) throw new InvalidGrantError('redirect_uri does not match');
    this.usedCodes.add(code.n, code.exp);
    return this.issueTokens(client.client_id, code.em, code.sc, resource?.href ?? code.rs);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    const p = this.signer.verify<TokenPayload>('rt', refreshToken);
    if (!p || p.cid !== this.clientHash(client.client_id) || this.revoked.has(p.jti)) {
      throw new InvalidGrantError('Refresh token is invalid or expired');
    }
    // Rotate: the old refresh token stops working once this one is issued.
    this.revoked.add(p.jti, p.exp);
    const granted = scopes?.length ? scopes.filter(s => p.sc.includes(s)) : p.sc;
    return this.issueTokens(client.client_id, p.em, granted, resource?.href ?? p.rs);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const p = this.signer.verify<TokenPayload>('at', token);
    if (!p || this.revoked.has(p.jti)) throw new InvalidTokenError('Access token is invalid or expired');
    if (p.rs && !sameResource(p.rs, this.opts.mcpUrl)) throw new InvalidTokenError('Token was issued for another resource');
    return {
      token,
      clientId: p.cid,
      scopes: p.sc,
      expiresAt: p.exp,
      resource: p.rs ? new URL(p.rs) : undefined,
      extra: { email: p.em }
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const p = this.signer.verify<TokenPayload>('rt', request.token) ?? this.signer.verify<TokenPayload>('at', request.token);
    if (p) this.revoked.add(p.jti, p.exp);
  }

  // ---- helpers ----

  private readCode(client: OAuthClientInformationFull, authorizationCode: string): CodePayload {
    const code = this.signer.verify<CodePayload>('ac', authorizationCode);
    if (!code || code.cid !== client.client_id) throw new InvalidGrantError('Authorization code is invalid or expired');
    return code;
  }

  private clientHash(clientId: string) {
    return this.signer.mac(`client:${clientId}`).slice(0, 22);
  }

  private issueTokens(clientId: string, email: string, scopes: string[], resource?: string): OAuthTokens {
    const cid = this.clientHash(clientId);
    const t = now();
    const access = this.signer.sign('at', { cid, em: email, sc: scopes, rs: resource, exp: t + this.accessTtl, jti: crypto.randomUUID() });
    const refresh = this.signer.sign('rt', { cid, em: email, sc: scopes, rs: resource, exp: t + this.refreshTtl, jti: crypto.randomUUID() });
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: this.accessTtl,
      refresh_token: refresh,
      scope: scopes.length ? scopes.join(' ') : undefined
    };
  }
}

function sameResource(a: string, b: URL): boolean {
  const strip = (u: string) => u.replace(/\/+$/, '');
  return strip(a) === strip(b.href);
}

export function safeEqual(a: string, b: string): boolean {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

function safeHost(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return 'unknown';
  }
}

function withParams(uri: string, params: Record<string, string | undefined>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.href;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

interface LoginPage {
  pending: string;
  clientName: string;
  redirectHost: string;
  askAccessCode: boolean;
  error?: string;
  email?: string;
}

function sendLoginPage(res: Response, p: LoginPage, status = 200) {
  res.status(status);
  res.set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    // No form-action directive: browsers apply it to the redirect back to the AI app after the form posts.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer'
  });
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect your Fleaflicker account</title>
<style>
  :root { color-scheme: light dark; --accent: #2f6f3e; }
  body { font: 16px/1.5 system-ui, -apple-system, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { width: min(26rem, 92vw); padding: 2rem; border: 1px solid color-mix(in srgb, CanvasText 15%, transparent); border-radius: 12px; }
  h1 { font-size: 1.35rem; margin: 0 0 .5rem; }
  p { margin: .5rem 0 1rem; color: color-mix(in srgb, CanvasText 75%, transparent); }
  label { display: block; font-weight: 600; margin: 1rem 0 .35rem; }
  input { width: 100%; box-sizing: border-box; padding: .65rem .75rem; font: inherit; border-radius: 8px; border: 1px solid color-mix(in srgb, CanvasText 30%, transparent); background: Field; color: FieldText; }
  .row { display: flex; gap: .75rem; margin-top: 1.5rem; }
  button { flex: 1; padding: .7rem; font: inherit; font-weight: 600; border-radius: 8px; border: 1px solid var(--accent); cursor: pointer; }
  button[value=allow] { background: var(--accent); color: #fff; }
  button[value=deny] { background: transparent; color: CanvasText; border-color: color-mix(in srgb, CanvasText 30%, transparent); }
  .error { background: color-mix(in srgb, #c62828 15%, Canvas); border: 1px solid #c62828; padding: .6rem .75rem; border-radius: 8px; }
  small { display: block; margin-top: 1.25rem; color: color-mix(in srgb, CanvasText 60%, transparent); }
</style></head>
<body><main>
  <h1>Connect your Fleaflicker account</h1>
  <p><strong>${esc(p.clientName)}</strong> (${esc(p.redirectHost)}) wants read-only access to your Fleaflicker leagues, rosters and matchups.</p>
  ${p.error ? `<p class="error" role="alert">${esc(p.error)}</p>` : ''}
  <form method="post" action="login">
    <input type="hidden" name="pending" value="${esc(p.pending)}">
    <label for="email">Fleaflicker account email</label>
    <input id="email" name="email" type="email" autocomplete="email" required value="${esc(p.email ?? '')}">
    ${
      p.askAccessCode
        ? `<label for="access_code">Server access code</label>
    <input id="access_code" name="access_code" type="password" autocomplete="off" required>`
        : ''
    }
    <div class="row">
      <button type="submit" name="action" value="deny" formnovalidate>Cancel</button>
      <button type="submit" name="action" value="allow">Connect</button>
    </div>
  </form>
  <small>Your Fleaflicker password is never asked for or stored. Fleaflicker's public API is read-only, so this connection can't change your team.</small>
</main></body></html>`);
}
