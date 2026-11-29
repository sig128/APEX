// nflverse (github.com/nflverse/nflverse-data): the open NFL data the R and Python communities
// use. Each file is a release asset, read as it downloads with only the columns we use. The
// source is injectable: tests pass rows directly, production downloads.
import { readCsvStream } from './csv.js'

export const NFLVERSE_BASE = 'https://github.com/nflverse/nflverse-data/releases/download'

// what each dataset is and the columns read from it
export const FILES = {
  players: { path: () => 'players/players.csv', cols: ['gsis_id', 'espn_id', 'pfr_id', 'display_name', 'position', 'latest_team', 'last_season'] },
  playerWeeks: {
    path: (yr) => `stats_player/stats_player_week_${yr}.csv`,
    cols: ['player_id', 'player_display_name', 'position', 'season', 'week', 'season_type', 'game_id', 'team', 'opponent_team', 'completions', 'attempts', 'passing_yards', 'passing_tds', 'sacks_suffered', 'carries', 'rushing_yards', 'rushing_tds', 'receptions', 'targets', 'receiving_yards', 'receiving_tds', 'receiving_air_yards', 'target_share', 'air_yards_share', 'wopr'],
  },
  teamWeeks: { path: (yr) => `stats_team/stats_team_week_${yr}.csv`, cols: ['season', 'week', 'team', 'season_type', 'game_id', 'opponent_team', 'completions', 'attempts', 'passing_yards', 'sacks_suffered', 'carries', 'rushing_yards', 'targets', 'receiving_air_yards'] },
  snaps: { path: (yr) => `snap_counts/snap_counts_${yr}.csv`, cols: ['game_id', 'season', 'game_type', 'week', 'player', 'pfr_player_id', 'position', 'team', 'offense_snaps', 'offense_pct'] },
  pbp: {
    path: (yr) => `pbp/play_by_play_${yr}.csv.gz`,
    gzip: true,
    cols: ['game_id', 'play_id', 'season_type', 'week', 'posteam', 'defteam', 'home_team', 'away_team', 'home_coach', 'away_coach', 'play_type', 'pass', 'rush', 'down', 'yardline_100', 'qtr', 'half_seconds_remaining', 'game_seconds_remaining', 'drive', 'wp', 'pass_oe', 'two_point_attempt', 'no_huddle', 'receiver_player_id', 'rusher_player_id', 'passer_player_id'],
  },
}

/**
 * Downloads a season's files. Each dataset comes back as arrays of rows in its FILES column
 * order; a file that fails throws (the caller keeps what it had).
 */
export function createNflverse({ fetch = globalThis.fetch, base = NFLVERSE_BASE, timeoutMs = 120_000 } = {}) {
  async function read(name, season) {
    const f = FILES[name]
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs)
    try {
      const res = await fetch(`${base}/${f.path(season)}`, { signal: ctrl.signal, headers: { 'user-agent': 'PropPickz (proppickz.com)' } })
      if (!res.ok) throw Object.assign(new Error(`nflverse ${name} ${season}: HTTP ${res.status}`), { status: res.status })
      const rows = []
      await readCsvStream(res.body, f.cols, (v) => rows.push(v), { gzip: Boolean(f.gzip) })
      return rows
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    /** Everything the tendencies need for one season, one file after another (they're big). */
    async load(season) {
      const out = {}
      for (const name of ['players', 'teamWeeks', 'playerWeeks', 'snaps', 'pbp']) out[name] = await read(name, season)
      return out
    },
    read,
  }
}
