/**
 * Turn Fleaflicker's verbose responses into compact objects a model can read cheaply.
 * A full league roster dump is ~250 KB raw; these shapes keep it to a few KB.
 */
import type { Json } from './fleaflicker.js';

const round2 = (n: number) => Math.round(n * 100) / 100;
/**
 * Read a FormattedDecimal. Protobuf JSON omits zero values, so { formatted: '0' } has no `value`;
 * fall back to parsing the formatted text ("1,323.95", "$40"); "—" means no value.
 */
const num = (d: Json): number | undefined => {
  if (typeof d?.value === 'number') return round2(d.value);
  const parsed = typeof d?.formatted === 'string' ? Number(d.formatted.replace(/[,$\s]/g, '')) : NaN;
  return d?.formatted && Number.isFinite(parsed) ? round2(parsed) : undefined;
};
const pct = (p: Json): number | undefined => (typeof p === 'number' ? Math.round(p * 100) : undefined);
const iso = (ms: Json): string | undefined => {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : undefined;
};

/** Drop undefined/null/empty-array fields so the JSON stays small. */
export function prune<T>(value: T): T {
  if (Array.isArray(value)) return value.map(prune) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      out[k] = prune(v);
    }
    return out as T;
  }
  return value;
}

export function teamRef(t: Json) {
  return t ? { id: t.id, name: t.name } : undefined;
}

export function record(t: Json) {
  return {
    record: t?.recordOverall?.formatted,
    rank: t?.recordOverall?.rank,
    points_for: num(t?.pointsFor),
    points_against: num(t?.pointsAgainst),
    streak: t?.streak?.formatted
  };
}

function injury(p: Json): string | undefined {
  const inj = p?.injury;
  if (!inj) return undefined;
  // Fleaflicker misspells this field ("typeAbbreviaition"); accept both spellings.
  const abbr = inj.typeAbbreviaition ?? inj.typeAbbreviation ?? inj.severity;
  return [abbr, inj.description].filter(Boolean).join(' - ');
}

function opponent(lp: Json): string | undefined {
  const g = lp?.requestedGames?.[0];
  const game = g?.game;
  if (!game) return undefined;
  const mine = lp?.proPlayer?.proTeamAbbreviation;
  const isHome = g.participant ? g.participant === 'HOME' : game.home?.abbreviation === mine;
  const opp = isHome ? game.away?.abbreviation : game.home?.abbreviation;
  if (!opp) return undefined;
  return `${isHome ? 'vs' : '@'} ${opp}`;
}

export interface PlayerOptions {
  news?: boolean;
  owner?: boolean;
}

/** A player as one compact object. */
export function player(lp: Json, opts: PlayerOptions = {}) {
  const p = lp?.proPlayer ?? {};
  const g = lp?.requestedGames?.[0]?.game;
  const latestNews = opts.news ? p.news?.[0] : undefined;
  return prune({
    id: p.id,
    name: p.nameFull,
    pos: p.position,
    team: p.proTeamAbbreviation,
    bye: p.nflByeWeek,
    injury: injury(p),
    opponent: opponent(lp),
    kickoff: iso(g?.startTimeEpochMilli),
    points: num(lp?.viewingActualPoints),
    projected: num(lp?.viewingProjectedPoints),
    owned_pct: typeof p.percentOwnedRatio === 'number' ? Math.round(p.percentOwnedRatio * 100) : undefined,
    fantasy_owner: opts.owner ? (lp?.owner?.name ?? 'Free agent') : undefined,
    news: latestNews
      ? prune({ title: latestNews.title, summary: latestNews.contents, analysis: latestNews.analysis, at: iso(latestNews.timeEpochMilli) })
      : undefined
  });
}

/** "Josh Allen (QB, BUF) [Q - Knee]" */
export function playerLine(lp: Json): string {
  const p = lp?.proPlayer ?? {};
  const inj = injury(p);
  return `${p.nameFull} (${p.position}, ${p.proTeamAbbreviation})${inj ? ` [${inj}]` : ''}`;
}

export function league(l: Json, sport: string) {
  const t = l.ownedTeam;
  return prune({
    sport,
    league_id: l.id,
    league_name: l.name,
    my_team: t ? { team_id: t.id, team_name: t.name, ...record(t) } : undefined,
    membership: l.membershipType
  });
}

export function standings(d: Json) {
  return prune({
    season: d.season,
    league: teamRef(d.league),
    divisions: (d.divisions ?? []).map((div: Json) => ({
      division: div.name,
      teams: (div.teams ?? []).map((t: Json) => ({
        team_id: t.id,
        team_name: t.name,
        owners: (t.owners ?? []).map((o: Json) => o.displayName),
        ...record(t),
        division_record: t.recordDivision?.formatted,
        postseason_record: t.recordPostseason?.formatted !== '0-0' ? t.recordPostseason?.formatted : undefined,
        waiver_budget: t.waiverAcquisitionBudget?.formatted
      }))
    }))
  });
}

export function roster(d: Json, teamId: number) {
  const out: { starters: Json[]; bench: Json[]; injured_reserve: Json[]; other: Json[] } = {
    starters: [],
    bench: [],
    injured_reserve: [],
    other: []
  };
  let projectedStarters = 0;
  let pointsStarters = 0;
  let ownerName: string | undefined;
  for (const group of d.groups ?? []) {
    const bucket =
      group.group === 'START'
        ? out.starters
        : group.group === 'INJURED'
          ? out.injured_reserve
          : group.group === undefined || group.group === 'BENCH'
            ? out.bench
            : out.other;
    for (const slot of group.slots ?? []) {
      const lp = slot.leaguePlayer;
      if (!lp) {
        if (group.group === 'START') bucket.push({ slot: slot.position?.label, player: 'EMPTY SLOT' });
        continue;
      }
      ownerName ??= lp.owner?.id === teamId ? lp.owner?.name : undefined;
      const pl = player(lp, { news: true });
      if (group.group === 'START') {
        projectedStarters += pl.projected ?? 0;
        pointsStarters += pl.points ?? 0;
      }
      bucket.push(prune({ slot: group.group === 'START' ? slot.position?.label : undefined, ...pl }));
    }
  }
  const owner = d.eligibleTeams?.find?.((t: Json) => t.id === teamId);
  return prune({
    team_id: teamId,
    team_name: owner?.name ?? ownerName,
    week: d.lineupPeriod?.value ?? d.lineupPeriod?.ordinal,
    starters_projected_total: projectedStarters > 0 ? round2(projectedStarters) : undefined,
    starters_points_total: pointsStarters > 0 ? round2(pointsStarters) : undefined,
    ...out
  });
}

export function leagueRosters(d: Json, myTeamId?: number) {
  return (d.rosters ?? []).map((r: Json) =>
    prune({
      team_id: r.team?.id,
      team_name: r.team?.name,
      is_my_team: myTeamId !== undefined && r.team?.id === myTeamId ? true : undefined,
      players: (r.players ?? []).map(playerLine)
    })
  );
}

function side(team: Json, score: Json) {
  return prune({
    team_id: team?.id,
    team_name: team?.name,
    record: team?.recordOverall?.formatted,
    score: num(score?.score),
    projected: num(score?.projected),
    win_probability_pct: score?.isWinProbabilitySet ? pct(score?.winProbability) : undefined,
    yet_to_play: score?.yetToPlay,
    in_play: score?.inPlay
  });
}

export function scoreboard(d: Json, myTeamId?: number) {
  const sp = d.schedulePeriod ?? {};
  const games = (d.games ?? []).map((g: Json) => {
    const winner = g.homeResult === 'WIN' ? g.home?.name : g.awayResult === 'WIN' ? g.away?.name : undefined;
    return prune({
      game_id: g.id,
      is_my_matchup: myTeamId !== undefined && (g.home?.id === myTeamId || g.away?.id === myTeamId) ? true : undefined,
      away: side(g.away, g.awayScore),
      home: side(g.home, g.homeScore),
      status: g.isFinalScore ? 'final' : g.isInProgress ? 'in progress' : 'upcoming',
      winner,
      playoffs: g.isPlayoffs,
      championship: g.isChampionshipGame
    });
  });
  return prune({
    season: sp.low?.season,
    week: sp.value ?? sp.ordinal,
    available_weeks: (d.eligibleSchedulePeriods ?? []).map((p: Json) => p.value ?? p.ordinal),
    league_median_score: d.extraMatchup?.type === 'EXTRA_MATCHUP_MEDIAN' ? num(d.extraMatchup.score) : undefined,
    games
  });
}

function boxTotals(points: Json) {
  const t = points?.total;
  return prune({
    score: num(t?.value),
    projected: num(t?.projected),
    best_possible_score: num(t?.optimum)
  });
}

export function boxscore(d: Json) {
  const g = d.game ?? {};
  const lineups = (d.lineups ?? []).map((group: Json) =>
    prune({
      group: group.group ?? 'BENCH',
      slots: (group.slots ?? []).map((s: Json) =>
        prune({
          slot: s.position?.label,
          away: s.away ? player(s.away) : undefined,
          home: s.home ? player(s.home) : undefined
        })
      )
    })
  );
  return prune({
    game_id: g.id,
    week: d.scoringPeriod?.ordinal,
    season: d.scoringPeriod?.season,
    status: g.isFinalScore ? 'final' : g.isInProgress ? 'in progress' : 'upcoming',
    away: { team_id: g.away?.id, team_name: g.away?.name, ...boxTotals(d.pointsAway), win_probability_pct: pct(d.pointsAway?.winProbability) },
    home: { team_id: g.home?.id, team_name: g.home?.name, ...boxTotals(d.pointsHome), win_probability_pct: pct(d.pointsHome?.winProbability) },
    lineups
  });
}

export function rules(d: Json) {
  return prune({
    roster_positions: (d.rosterPositions ?? []).map((p: Json) =>
      prune({ slot: p.label, starters: p.start, min: p.min, max: p.max, eligible: p.eligibility })
    ),
    num_starters: d.numStarters,
    num_bench: d.numBench,
    max_roster_size: d.maxRosterSize,
    scoring: (d.groups ?? []).map((grp: Json) => ({
      category: grp.label,
      rules: (grp.scoringRules ?? []).map((r: Json) => {
        const applies = r.applyToAll ? '' : r.applyTo?.length ? ` [${r.applyTo.join('/')}]` : '';
        return `${r.description ?? r.category?.namePlural}${applies}`;
      })
    }))
  });
}

export function transactions(d: Json) {
  return prune({
    next_offset: d.resultOffsetNext,
    items: (d.items ?? []).map((it: Json) => {
      const t = it.transaction ?? {};
      return prune({
        at: iso(it.timeEpochMilli),
        // Protobuf JSON omits the enum's default value, TRANSACTION_ADD.
        type: String(t.type ?? 'TRANSACTION_ADD').replace(/^TRANSACTION_/, '').toLowerCase(),
        team: t.team?.name,
        player: t.player ? playerLine(t.player) : undefined,
        bid: num(t.bidAmount) ?? t.bidAmount,
        waiver_result: t.waiverResolutionTeams
          ?.filter?.((w: Json) => w.resolutionType)
          .map((w: Json) => `${w.team?.name}: ${String(w.resolutionType).toLowerCase()}`)
      });
    })
  });
}

export function trades(d: Json) {
  // resultTotal is left out: Fleaflicker reports the same number (1300) for every league.
  return prune({
    next_offset: d.resultOffsetNext,
    trade_deadline_passed: d.deadlinePassed,
    trades: (d.trades ?? []).map((t: Json) =>
      prune({
        trade_id: t.id,
        // Protobuf JSON omits the enum's default value, TRADE_STATUS_OPEN.
        status: String(t.status ?? 'TRADE_STATUS_OPEN').replace(/^TRADE_STATUS_/, '').toLowerCase(),
        description: t.description,
        proposed: iso(t.proposedOn),
        approved: iso(t.approvedOn),
        teams: (t.teams ?? []).map((tt: Json) => ({
          team: tt.team?.name,
          receives: (tt.playersObtained ?? []).map(playerLine),
          picks_received: (tt.picksObtained ?? []).map(pickLine)
        }))
      })
    )
  });
}

function pickLine(p: Json): string {
  const s = p?.slot ?? p?.pick?.slot ?? {};
  const season = p?.season ?? p?.pick?.season;
  return [season, s.round ? `round ${s.round}` : undefined, s.slot ? `pick ${s.slot}` : undefined]
    .filter(Boolean)
    .join(' ');
}

export function picks(d: Json) {
  return (d.picks ?? []).map((p: Json) =>
    prune({
      season: p.season,
      round: p.slot?.round,
      pick_in_round: p.slot?.slot,
      overall: p.slot?.overall,
      original_team: p.originalOwner?.name,
      owned_by: p.ownedBy?.name
    })
  );
}

export function draftBoard(d: Json) {
  const picksOut: Json[] = [];
  for (const row of d.rows ?? []) {
    for (const cell of row.cells ?? []) {
      picksOut.push(
        prune({
          round: cell.slot?.round ?? row.round,
          pick: cell.slot?.slot,
          overall: cell.slot?.overall,
          team: cell.team?.name,
          player: cell.player ? playerLine(cell.player) : undefined,
          keeper: cell.keeper || undefined
        })
      );
    }
  }
  return prune({
    in_progress: d.isInProgress,
    picks: picksOut,
    note: picksOut.length === 0 ? 'No draft board for this league/season (auction leagues and undrafted seasons return none).' : undefined
  });
}

const SORT_LABELS: Record<string, string> = {
  SORT_SEASON_TOTAL: 'season total points',
  SORT_SEASON_AVERAGE: 'season average points',
  SORT_SCORING_PERIOD: 'points this week',
  SORT_LAST_X_SHORT: 'points over recent games (short window)',
  SORT_LAST_X_LONG: 'points over recent games (long window)',
  SORT_DRAFT_RANKING: 'draft ranking'
};

export function playerListing(d: Json) {
  // In listings, Fleaflicker's "actual points" field carries the value the list is sorted by.
  const sortLabel = SORT_LABELS[d.sort as string];
  return prune({
    total: d.resultTotal,
    next_offset: d.resultOffsetNext,
    sorted_by: sortLabel ?? 'projected points this week',
    players: (d.players ?? []).map((lp: Json) => {
      const { points, ...rest } = player(lp, { owner: true });
      return prune({ ...rest, sort_value: sortLabel ? points : undefined });
    })
  });
}
