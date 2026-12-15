import { api, SPORTS, type Json, type Sport, type UserRef } from './fleaflicker.js';

/** The Fleaflicker identity a connection is linked to. */
export interface LinkedAccount extends UserRef {
  /** Optional default league when the account is in several. */
  defaultLeagueId?: number;
}

export interface UserLeague {
  sport: Sport;
  league: Json;
}

/** Leagues the account is in this season (all sports unless one is given). */
export async function findLeagues(account: LinkedAccount, sport?: Sport, season?: number): Promise<UserLeague[]> {
  const sports = sport ? [sport] : [...SPORTS];
  const results = await Promise.allSettled(sports.map(s => api.userLeagues(s, account, season)));
  const out: UserLeague[] = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      for (const league of r.value?.leagues ?? []) out.push({ sport: sports[i], league });
    }
  });
  // If every sport failed, surface the error rather than pretending there are no leagues.
  if (out.length === 0 && results.every(r => r.status === 'rejected')) {
    throw (results[0] as PromiseRejectedResult).reason;
  }
  return out;
}

export interface ResolvedLeague {
  sport: Sport;
  leagueId: number;
  leagueName?: string;
  myTeamId?: number;
  myTeamName?: string;
}

export class UserFacingError extends Error {}

/**
 * Work out which league (and which of the user's teams) a tool call is about.
 * - league_id given: use it, and find the user's team in it if they have one.
 * - no league_id: use the default league, or the only league the user is in.
 */
export async function resolveLeague(
  account: LinkedAccount,
  args: { league_id?: number; sport?: Sport; season?: number }
): Promise<ResolvedLeague> {
  const wanted = args.league_id ?? account.defaultLeagueId;
  // Look up the user's leagues for the season asked about, so "my team" works for past seasons too.
  const leagues = await findLeagues(account, args.sport, args.season);

  if (wanted !== undefined) {
    const match = leagues.find(l => l.league.id === wanted);
    if (match) return fromUserLeague(match);
    return { sport: args.sport ?? 'NFL', leagueId: wanted };
  }

  if (leagues.length === 1) return fromUserLeague(leagues[0]);
  if (leagues.length === 0) {
    throw new UserFacingError(
      'No Fleaflicker leagues were found for the linked account this season. Pass league_id (and sport if not NFL) to look up a specific league.'
    );
  }
  const list = leagues.map(l => `${l.league.id} (${l.sport}): ${l.league.name}`).join('; ');
  throw new UserFacingError(`The linked account is in several leagues; pass league_id. Leagues: ${list}`);
}

function fromUserLeague(l: UserLeague): ResolvedLeague {
  return {
    sport: l.sport,
    leagueId: l.league.id,
    leagueName: l.league.name,
    myTeamId: l.league.ownedTeam?.id,
    myTeamName: l.league.ownedTeam?.name
  };
}
