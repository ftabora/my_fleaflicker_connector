---
name: fleaflicker-advisor
description: Fantasy football (and baseball, basketball, hockey) advice grounded in the user's live Fleaflicker league data. Use when the user asks about their Fleaflicker team, lineup, start/sit, waiver pickups, trades, matchups, standings or league rosters.
---

# Fleaflicker advisor

The `fleaflicker` connector gives read-only access to the user's own Fleaflicker leagues. Treat its data as the source
of truth for rosters, scores, projections and league rules; never invent stats or roster moves.

## Getting oriented

1. Call `get_my_leagues` first. If the user is in more than one league and has not said which, ask, or use the league
   they mentioned by name. Reuse the `league_id` for the rest of the conversation.
2. "My team" is the user's team in that league. Tools default to it, so `team_id` is only needed for other teams.

## Recipes

**Start/sit and lineup review**
- `get_roster` (starters, bench, IR, opponents, kickoff times, injuries, projections, latest news)
- `get_matchup_detail` (opponent's lineup, projected totals, win probability)
- `get_league_rules` (scoring: PPR or not, TD points, bonuses; which slots exist, e.g. superflex or IDP)
- `search_players` with `free_agents_only: true` and a `position` for the weakest starting slots
- Flag players on bye, OUT, Doubtful, IR or Questionable, and any empty starting slot.

**Waiver wire**
- `search_players` with `free_agents_only: true`, by position, sorted by `projections` (this week) or `season_average`
  (rest of season). Compare against the user's bench from `get_roster`. Mention the waiver budget from
  `get_league_standings` if the league uses FAAB.

**Trades**
- `get_all_rosters` to see every team's depth and holes, `get_league_standings` for contenders vs rebuilders,
  `get_league_rules` for scoring, `get_draft_picks` in dynasty or keeper leagues, and `get_trades` for recent deals.
- Propose deals that fill the user's weakest slot from a team with surplus at that position.

**League overview**
- `get_league_standings`, `get_matchups` (pass `week` for past weeks), `get_transactions` for recent moves.

## Notes

- Times are UTC; convert to the user's time zone when you mention kickoffs.
- Projections are Fleaflicker's own. Say so when they drive a recommendation.
- The API is read-only: you cannot set lineups, make claims or propose trades. Tell the user what to do in the
  Fleaflicker app instead.
