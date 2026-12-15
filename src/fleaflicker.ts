/**
 * Minimal client for Fleaflicker's public, read-only HTTP API.
 * Docs: https://www.fleaflicker.com/api-docs/index.html
 *
 * The API needs no key. Every endpoint is a GET under https://www.fleaflicker.com/api/
 * and returns camelCase JSON (the docs show snake_case, but responses are camelCase).
 */

export const SPORTS = ['NFL', 'MLB', 'NBA', 'NHL'] as const;
export type Sport = (typeof SPORTS)[number];

const BASE_URL = process.env.FLEAFLICKER_API_BASE ?? 'https://www.fleaflicker.com/api';
const CACHE_TTL_MS = Number(process.env.FLEAFLICKER_CACHE_TTL_MS ?? 60_000);
const CACHE_MAX_ENTRIES = 500;
const TIMEOUT_MS = 15_000;

// The API returns loosely structured protobuf-derived JSON; we read it defensively.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export class FleaflickerError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly endpoint: string
  ) {
    super(message);
  }
}

type Params = Record<string, string | number | boolean | undefined | null | Array<string | number>>;

const cache = new Map<string, { expires: number; data: Json }>();

function buildUrl(endpoint: string, params: Params): string {
  const url = new URL(`${BASE_URL}/${endpoint}`);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const v of value) url.searchParams.append(key, String(v));
    } else {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

export async function call(endpoint: string, params: Params): Promise<Json> {
  const url = buildUrl(endpoint, params);
  const now = Date.now();
  const hit = cache.get(url);
  if (hit && hit.expires > now) return hit.data;

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'fleaflicker-mcp/1.0' },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (err) {
    throw new FleaflickerError(`Could not reach Fleaflicker (${(err as Error).message})`, 0, endpoint);
  }

  const text = await res.text();
  let data: Json;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new FleaflickerError(`Fleaflicker returned a non-JSON response (HTTP ${res.status})`, res.status, endpoint);
  }
  if (!res.ok) {
    throw new FleaflickerError(data?.message ?? `Fleaflicker returned HTTP ${res.status}`, res.status, endpoint);
  }

  if (cache.size >= CACHE_MAX_ENTRIES) {
    for (const [k, v] of cache) if (v.expires <= now) cache.delete(k);
    if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  }
  cache.set(url, { expires: now + CACHE_TTL_MS, data });
  return data;
}

export interface UserRef {
  email?: string;
  userId?: number;
}

export const api = {
  userLeagues: (sport: Sport, user: UserRef, season?: number) =>
    call('FetchUserLeagues', { sport, email: user.email, user_id: user.userId, season }),

  standings: (sport: Sport, leagueId: number, season?: number) =>
    call('FetchLeagueStandings', { sport, league_id: leagueId, season }),

  roster: (sport: Sport, leagueId: number, teamId: number, season?: number, scoringPeriod?: number) =>
    call('FetchRoster', { sport, league_id: leagueId, team_id: teamId, season, scoring_period: scoringPeriod }),

  leagueRosters: (sport: Sport, leagueId: number, season?: number, scoringPeriod?: number) =>
    call('FetchLeagueRosters', { sport, league_id: leagueId, season, scoring_period: scoringPeriod }),

  scoreboard: (sport: Sport, leagueId: number, season?: number, scoringPeriod?: number) =>
    call('FetchLeagueScoreboard', { sport, league_id: leagueId, season, scoring_period: scoringPeriod }),

  boxscore: (sport: Sport, leagueId: number, fantasyGameId: string, scoringPeriod?: number) =>
    call('FetchLeagueBoxscore', {
      sport,
      league_id: leagueId,
      fantasy_game_id: fantasyGameId,
      scoring_period: scoringPeriod
    }),

  rules: (sport: Sport, leagueId: number) => call('FetchLeagueRules', { sport, league_id: leagueId }),

  transactions: (sport: Sport, leagueId: number, teamId?: number, offset?: number) =>
    call('FetchLeagueTransactions', { sport, league_id: leagueId, team_id: teamId, result_offset: offset }),

  trades: (sport: Sport, leagueId: number, filter: string, offset?: number) =>
    call('FetchTrades', { sport, league_id: leagueId, filter, result_offset: offset }),

  teamPicks: (sport: Sport, leagueId: number, teamId: number) =>
    call('FetchTeamPicks', { sport, league_id: leagueId, team_id: teamId }),

  draftBoard: (sport: Sport, leagueId: number, season?: number, draftNumber?: number) =>
    call('FetchLeagueDraftBoard', { sport, league_id: leagueId, season, draft_number: draftNumber }),

  playerListing: (
    sport: Sport,
    leagueId: number,
    opts: { query?: string; position?: string; freeAgentsOnly?: boolean; sort?: string; offset?: number }
  ) =>
    call('FetchPlayerListing', {
      sport,
      league_id: leagueId,
      'filter.query': opts.query,
      'filter.position.eligibility': opts.position,
      'filter.free_agent_only': opts.freeAgentsOnly ? true : undefined,
      sort: opts.sort,
      result_offset: opts.offset
    })
};
