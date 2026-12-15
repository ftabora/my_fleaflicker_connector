#!/usr/bin/env node
/**
 * Local mode: runs over stdio for Claude Desktop, Claude Code or Perplexity's Mac app.
 * The account is set with environment variables instead of a sign-in page:
 *   FLEAFLICKER_EMAIL=you@example.com       (or FLEAFLICKER_USER_ID=123456)
 *   FLEAFLICKER_LEAGUE_ID=123456             (optional default league)
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './tools.js';

const email = process.env.FLEAFLICKER_EMAIL?.trim();
const userId = process.env.FLEAFLICKER_USER_ID ? Number(process.env.FLEAFLICKER_USER_ID) : undefined;
const defaultLeagueId = process.env.FLEAFLICKER_LEAGUE_ID ? Number(process.env.FLEAFLICKER_LEAGUE_ID) : undefined;

if (!email && !userId) {
  console.error('Set FLEAFLICKER_EMAIL (the email on your Fleaflicker account) or FLEAFLICKER_USER_ID.');
  process.exit(1);
}

const server = createServer({ email, userId, defaultLeagueId });
await server.connect(new StdioServerTransport());
console.error('Fleaflicker MCP server running on stdio');
