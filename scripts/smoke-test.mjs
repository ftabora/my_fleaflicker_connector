#!/usr/bin/env node
// Quick check against the live Fleaflicker API in local mode.
// Usage: FLEAFLICKER_EMAIL=you@example.com node scripts/smoke-test.mjs [league_id]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const leagueId = process.argv[2] ? Number(process.argv[2]) : undefined;
const client = new Client({ name: 'smoke-test', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../dist/stdio.js', import.meta.url).pathname], env: process.env }));

for (const [name, args] of [
  ['get_my_leagues', {}],
  ['get_roster', { league_id: leagueId }],
  ['get_matchups', { league_id: leagueId }]
]) {
  const res = await client.callTool({ name, arguments: args });
  console.log(`\n=== ${name}${res.isError ? ' (error)' : ''}\n${res.content[0].text.slice(0, 1500)}`);
}
await client.close();
