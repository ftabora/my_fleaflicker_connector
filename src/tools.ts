import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { api, FleaflickerError, SPORTS, type Sport } from './fleaflicker.js';
import { findLeagues, resolveLeague, UserFacingError, type LinkedAccount, type ResolvedLeague } from './context.js';
import * as fmt from './format.js';

export const SERVER_NAME = 'fleaflicker';
export const SERVER_VERSION = '1.0.0';

const INSTRUCTIONS = `Fleaflicker fantasy sports data for the signed-in user's own leagues (read-only).
Start with get_my_leagues to learn the user's leagues, teams and records. Every other tool accepts an optional league_id;
when the user is in exactly one league it can be left out. "My team" means the user's team in that league.
Weeks are Fleaflicker scoring periods. Data is live from Fleaflicker and cached for about a minute.
For lineup or trade advice, read the user's roster, the matchup, and the league's scoring rules before answering.`;

const sport = z.enum(SPORTS).optional().describe('NFL (default), MLB, NBA or NHL. Usually inferred from the league.');
const leagueId = z.number().int().positive().optional().describe("Fleaflicker league ID. Optional if the user is in one league.");
const season = z.number().int().optional().describe('Season year, e.g. 2026. Defaults to the current season.');
const week = z.number().int().positive().optional().describe('Week / scoring period. Defaults to the current one.');
const teamId = z.number().int().positive().optional().describe("Fleaflicker team ID. Defaults to the user's own team.");
const offset = z.number().int().min(0).optional().describe('Paging offset from a previous next_offset.');

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: true } as const;

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

function fail(err: unknown): ToolResult {
  let message: string;
  if (err instanceof UserFacingError) message = err.message;
  else if (err instanceof FleaflickerError) message = `Fleaflicker error (${err.endpoint}): ${err.message}`;
  else message = `Unexpected error: ${(err as Error)?.message ?? String(err)}`;
  return { content: [{ type: 'text', text: message }], isError: true };
}

function leagueHeader(l: ResolvedLeague) {
  return fmt.prune({
    sport: l.sport,
    league_id: l.leagueId,
    league_name: l.leagueName,
    my_team: l.myTeamId ? { team_id: l.myTeamId, team_name: l.myTeamName } : undefined
  });
}

/**
 * The scoreboard for a week. With no week given, Fleaflicker returns the last completed week, so switch to
 * the week that contains today (marked containsNow), when there is one.
 */
async function scoreboardFor(l: ResolvedLeague, season?: number, week?: number) {
  const board = await api.scoreboard(l.sport, l.leagueId, season, week);
  if (week !== undefined) return board;
  const periods: Array<{ value?: number; ordinal?: number; containsNow?: boolean; low?: { isNow?: boolean } }> =
    board.eligibleSchedulePeriods ?? [];
  const current = periods.find(p => p.containsNow || p.low?.isNow);
  const currentWeek = current?.value ?? current?.ordinal;
  const shownWeek = board.schedulePeriod?.value ?? board.schedulePeriod?.ordinal;
  if (currentWeek === undefined || currentWeek === shownWeek) return board;
  return api.scoreboard(l.sport, l.leagueId, season, currentWeek);
}

function requireTeam(l: ResolvedLeague, team?: number): number {
  const id = team ?? l.myTeamId;
  if (!id) {
    throw new UserFacingError(
      `The linked account has no team in league ${l.leagueId}; pass team_id (see get_league_standings for team IDs).`
    );
  }
  return id;
}

/** Build an MCP server whose tools act for one linked Fleaflicker account. */
export function createServer(account: LinkedAccount): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  const resolve = (args: { league_id?: number; sport?: Sport; season?: number }) => resolveLeague(account, args);

  server.registerTool(
    'get_my_leagues',
    {
      title: 'My leagues and teams',
      description:
        "List the user's Fleaflicker leagues for a season with their team in each (team ID, record, rank, points). Call this first.",
      inputSchema: { sport, season },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const leagues = await findLeagues(account, args.sport, args.season);
        return ok({
          season: args.season ?? 'current',
          leagues: leagues.map(l => fmt.league(l.league, l.sport)),
          note: leagues.length === 0 ? 'No leagues found for this season. Try another season or sport.' : undefined
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'get_league_standings',
    {
      title: 'League standings',
      description: 'Standings by division: every team with owners, record, rank, points for/against, streak and waiver budget.',
      inputSchema: { league_id: leagueId, sport, season },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        const data = await api.standings(l.sport, l.leagueId, args.season);
        return ok({ ...leagueHeader(l), ...fmt.standings(data) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'get_roster',
    {
      title: 'Team roster and lineup',
      description:
        "A team's lineup for a week: starters by slot, bench and IR, with each player's NFL team, opponent, kickoff, injury, projected and actual points and latest news. Defaults to the user's team this week.",
      inputSchema: { league_id: leagueId, sport, team_id: teamId, week, season },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        const team = requireTeam(l, args.team_id);
        const data = await api.roster(l.sport, l.leagueId, team, args.season, args.week);
        return ok({ ...leagueHeader(l), ...fmt.roster(data, team) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'get_all_rosters',
    {
      title: 'All league rosters',
      description:
        'Every team in the league with its full roster as "Name (POS, TEAM) [injury]". Use it for trade targets, positional needs and who owns whom.',
      inputSchema: { league_id: leagueId, sport, week, season },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        const data = await api.leagueRosters(l.sport, l.leagueId, args.season, args.week);
        return ok({ ...leagueHeader(l), teams: fmt.leagueRosters(data, l.myTeamId) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'get_matchups',
    {
      title: 'Weekly matchups / scoreboard',
      description:
        "All matchups for a week with scores, projections, status and winners; the user's game is flagged is_my_matchup. Also lists the weeks available.",
      inputSchema: { league_id: leagueId, sport, week, season },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        const data = await scoreboardFor(l, args.season, args.week);
        return ok({ ...leagueHeader(l), ...fmt.scoreboard(data, l.myTeamId) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'get_matchup_detail',
    {
      title: 'Matchup box score',
      description:
        "Head-to-head box score: both lineups slot by slot with each player's points and projection, team totals, projections, best possible score and win probability. Defaults to the user's matchup this week; pass game_id (from get_matchups) or team_id for another.",
      inputSchema: {
        league_id: leagueId,
        sport,
        game_id: z.string().optional().describe('Fantasy game ID from get_matchups.'),
        team_id: teamId,
        week,
        season
      },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        let gameId = args.game_id;
        let scoringPeriod = args.week;
        if (!gameId) {
          const team = requireTeam(l, args.team_id);
          const board = await scoreboardFor(l, args.season, args.week);
          const game = (board.games ?? []).find(
            (g: { home?: { id?: number }; away?: { id?: number } }) => g.home?.id === team || g.away?.id === team
          );
          if (!game) throw new UserFacingError(`No matchup found for team ${team} in that week (bye or off week?).`);
          gameId = String(game.id);
          scoringPeriod = scoringPeriod ?? board.schedulePeriod?.value;
        }
        const data = await api.boxscore(l.sport, l.leagueId, gameId, scoringPeriod);
        return ok({ ...leagueHeader(l), ...fmt.boxscore(data) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'get_league_rules',
    {
      title: 'Roster and scoring rules',
      description: 'Roster slots (starters, bench, limits) and every scoring rule in plain language, e.g. PPR, passing TD points, bonuses.',
      inputSchema: { league_id: leagueId, sport },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        const data = await api.rules(l.sport, l.leagueId);
        return ok({ ...leagueHeader(l), ...fmt.rules(data) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'get_transactions',
    {
      title: 'Transactions',
      description: 'Recent adds, drops, waiver claims and trades, newest first, league-wide or for one team. Pages of ~30.',
      inputSchema: {
        league_id: leagueId,
        sport,
        team_id: z.number().int().positive().optional().describe('Only this team (default: whole league).'),
        offset
      },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        const data = await api.transactions(l.sport, l.leagueId, args.team_id, args.offset);
        return ok({ ...leagueHeader(l), ...fmt.transactions(data) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  const TRADE_FILTERS = {
    completed: 'TRADES_COMPLETED',
    under_review: 'TRADES_UNDER_REVIEW',
    mine_open: 'TRADES_OWNER_OPEN',
    mine_any: 'TRADES_OWNER_ANY'
  } as const;

  server.registerTool(
    'get_trades',
    {
      title: 'Trades',
      description:
        "League trades with who received which players and picks. Note: 'mine_open' and 'mine_any' rely on a Fleaflicker login session and usually return nothing through the public API.",
      inputSchema: {
        league_id: leagueId,
        sport,
        filter: z
          .enum(['completed', 'under_review', 'mine_open', 'mine_any'])
          .optional()
          .describe('Default: completed.'),
        offset
      },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        const data = await api.trades(l.sport, l.leagueId, TRADE_FILTERS[args.filter ?? 'completed'], args.offset);
        return ok({ ...leagueHeader(l), ...fmt.trades(data) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'search_players',
    {
      title: 'Search players / free agents',
      description:
        "Search the league's player pool by name or position, optionally free agents only, with projections, this week's points, ownership % and which fantasy team owns each player. Pages of 30.",
      inputSchema: {
        league_id: leagueId,
        sport,
        query: z.string().optional().describe('Player name or part of it.'),
        position: z.string().optional().describe('Position, e.g. QB, RB, WR, TE, K, D/ST (NFL); C, 1B, SP (MLB).'),
        free_agents_only: z.boolean().optional().describe('Only unowned players.'),
        sort: z
          .enum(['projections', 'season_total', 'season_average', 'this_week', 'last_3', 'last_5', 'draft_ranking'])
          .optional()
          .describe('Default: projections.'),
        offset
      },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        const sortMap: Record<string, string> = {
          projections: 'SORT_PROJECTIONS',
          season_total: 'SORT_SEASON_TOTAL',
          season_average: 'SORT_SEASON_AVERAGE',
          this_week: 'SORT_SCORING_PERIOD',
          last_3: 'SORT_LAST_X_SHORT',
          last_5: 'SORT_LAST_X_LONG',
          draft_ranking: 'SORT_DRAFT_RANKING'
        };
        const data = await api.playerListing(l.sport, l.leagueId, {
          query: args.query,
          position: args.position?.toUpperCase(),
          freeAgentsOnly: args.free_agents_only,
          sort: args.sort ? sortMap[args.sort] : undefined,
          offset: args.offset
        });
        return ok({ ...leagueHeader(l), ...fmt.playerListing(data) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'get_draft_picks',
    {
      title: 'Future draft picks',
      description: "Future draft picks a team owns (season, round, original team). Defaults to the user's team. Useful in dynasty/keeper leagues.",
      inputSchema: { league_id: leagueId, sport, team_id: teamId },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        const team = requireTeam(l, args.team_id);
        const data = await api.teamPicks(l.sport, l.leagueId, team);
        return ok({ ...leagueHeader(l), team_id: team, picks: fmt.picks(data) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    'get_draft_results',
    {
      title: 'Draft board',
      description: "The league's draft results pick by pick (snake drafts; auction leagues return none).",
      inputSchema: {
        league_id: leagueId,
        sport,
        season,
        draft_number: z.number().int().positive().optional().describe('1-based draft index if the league held several; default latest.')
      },
      annotations: READ_ONLY
    },
    async args => {
      try {
        const l = await resolve(args);
        const data = await api.draftBoard(l.sport, l.leagueId, args.season, args.draft_number);
        return ok({ ...leagueHeader(l), ...fmt.draftBoard(data) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerPrompt(
    'lineup_advice',
    {
      title: 'Start/sit advice for this week',
      description: "Review the user's lineup against this week's matchup and league scoring.",
      argsSchema: { league_id: z.string().optional().describe('League ID (optional if you are in one league).') }
    },
    ({ league_id }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Using the Fleaflicker tools${league_id ? ` for league ${league_id}` : ''}: get my roster, my matchup detail and the league scoring rules, then check injuries and the best free agents at my weakest starting slots. Recommend who to start, sit, add and drop this week, with a short reason for each.`
          }
        }
      ]
    })
  );

  server.registerPrompt(
    'league_report',
    {
      title: 'League power report',
      description: 'Standings, matchups and roster strengths across the league.',
      argsSchema: { league_id: z.string().optional().describe('League ID (optional if you are in one league).') }
    },
    ({ league_id }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Using the Fleaflicker tools${league_id ? ` for league ${league_id}` : ''}: pull the standings, this week's matchups and all rosters. Write a short power ranking with each team's strengths and holes, and flag trade partners whose needs complement my team.`
          }
        }
      ]
    })
  );

  return server;
}
