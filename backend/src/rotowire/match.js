// Finding RotoWire's players, teams and games among ours. RotoWire has its own ids, so players are
// matched by name and team (then position), teams by their codes (a few differ from ESPN's), and
// games by the two teams and the date.
import { nameKey } from '../lib/util.js'

// RotoWire codes that differ from ESPN's, per league (both sides upper case)
export const TEAM_ALIASES = {
  nfl: { JAC: 'JAX', WAS: 'WSH', LA: 'LAR', STL: 'LAR', SD: 'LAC', OAK: 'LV', LVR: 'LV', GNB: 'GB', KAN: 'KC', NOR: 'NO', NWE: 'NE', SFO: 'SF', TAM: 'TB', ARZ: 'ARI', HST: 'HOU', CLV: 'CLE', BLT: 'BAL' },
  nba: { GSW: 'GS', NYK: 'NY', SAS: 'SA', NOP: 'NO', NOR: 'NO', UTA: 'UTAH', WAS: 'WSH', PHO: 'PHX', BRK: 'BKN', CHO: 'CHA', CHH: 'CHA' },
  nhl: { LAK: 'LA', NJD: 'NJ', SJS: 'SJ', TBL: 'TB', WAS: 'WSH', VEG: 'VGK', LV: 'VGK', MON: 'MTL', NAS: 'NSH', CLB: 'CBJ', CAL: 'CGY', UTA: 'UTAH', WIN: 'WPG', ARI: 'UTAH', PHX: 'UTAH' },
  mlb: { CHW: 'CWS', KCR: 'KC', SDP: 'SD', SFG: 'SF', TBR: 'TB', WSN: 'WSH', WAS: 'WSH', AZ: 'ARI', OAK: 'ATH' },
  wnba: { LVA: 'LV', LAS: 'LA', NYL: 'NY', PHO: 'PHX', WAS: 'WSH', CON: 'CONN', GSV: 'GS', DAL: 'DAL' },
}

/** Our teams by code: resolve(code) gives our team id, or null. */
export function teamIndex(teams, league) {
  const byAbbr = new Map()
  for (const t of teams || []) if (t?.abbr) byAbbr.set(String(t.abbr).toUpperCase(), String(t.id))
  const alias = TEAM_ALIASES[league] || {}
  return {
    resolve(code) {
      const c = String(code || '').toUpperCase().trim()
      if (!c) return null
      return byAbbr.get(c) || byAbbr.get(alias[c] || '') || null
    },
    size: byAbbr.size,
  }
}

const POS_FAMILY = {
  QB: 'QB', RB: 'RB', HB: 'RB', FB: 'RB', WR: 'WR', TE: 'TE', K: 'K', PK: 'K', P: 'P',
  OT: 'OL', OG: 'OL', OL: 'OL', T: 'OL', G: 'OL', C: 'OL',
  DE: 'DL', DT: 'DL', NT: 'DL', DL: 'DL', EDGE: 'DL', LB: 'LB', OLB: 'LB', ILB: 'LB', MLB: 'LB',
  CB: 'DB', S: 'DB', FS: 'DB', SS: 'DB', DB: 'DB',
}
const posFamily = (p) => POS_FAMILY[String(p || '').toUpperCase().split(/[/,\s]/)[0]] || String(p || '').toUpperCase().split(/[/,\s]/)[0] || ''

/** First names people go by: "Gabe" for Gabriel, and so on (both ways). */
const NICK = [
  ['gabriel', 'gabe'], ['joshua', 'josh'], ['matthew', 'matt'], ['michael', 'mike'], ['christopher', 'chris'], ['nicholas', 'nick'], ['benjamin', 'ben'],
  ['william', 'will'], ['robert', 'rob'], ['daniel', 'dan'], ['anthony', 'tony'], ['kenneth', 'ken'], ['jonathan', 'jon'], ['zachary', 'zach'],
  ['samuel', 'sam'], ['joseph', 'joe'], ['nathaniel', 'nate'], ['cameron', 'cam'], ['alexander', 'alex'], ['jacob', 'jake'], ['bradley', 'brad'],
  ['patrick', 'pat'], ['timothy', 'tim'], ['thomas', 'tom'], ['jeffrey', 'jeff'], ['stephen', 'steve'], ['steven', 'steve'], ['andrew', 'drew'],
  ['dwayne', 'dj'], ['donald', 'don'], ['richard', 'rich'], ['charles', 'charlie'], ['edward', 'eddie'], ['frederick', 'fred'], ['gregory', 'greg'],
]
const NICKS = new Map()
for (const [a, b] of NICK) {
  NICKS.set(a, [...(NICKS.get(a) || []), b])
  NICKS.set(b, [...(NICKS.get(b) || []), a])
}

/**
 * Our players for matching. find({ first, last, name, teamId, pos }) gives our player or null:
 * the full name first (on his team when two share it), then a first name he goes by, then his
 * last name on his team at his position when only one fits.
 */
export function playerIndex(players) {
  const byName = new Map()
  const byLast = new Map()
  for (const p of players || []) {
    if (!p?.id || !p.name) continue
    const k = nameKey(p.name)
    if (!k) continue
    if (!byName.has(k)) byName.set(k, [])
    byName.get(k).push(p)
    const last = k.split(' ').slice(1).join(' ') || k
    if (!byLast.has(last)) byLast.set(last, [])
    byLast.get(last).push(p)
  }
  const pickOne = (list, teamId, pos) => {
    if (!list?.length) return null
    if (list.length === 1) return !teamId || !list[0].teamId || String(list[0].teamId) === String(teamId) || !pos || posFamily(list[0].pos) === posFamily(pos) ? list[0] : null
    const onTeam = teamId ? list.filter((p) => String(p.teamId) === String(teamId)) : list
    if (onTeam.length === 1) return onTeam[0]
    const fam = posFamily(pos)
    const atPos = (onTeam.length ? onTeam : list).filter((p) => fam && posFamily(p.pos) === fam)
    return atPos.length === 1 ? atPos[0] : null
  }
  return {
    size: byName.size,
    find({ first = '', last = '', name = '', teamId = null, pos = '' } = {}) {
      const full = nameKey(name || `${first} ${last}`)
      if (!full) return null
      const hit = pickOne(byName.get(full), teamId, pos)
      if (hit) return hit
      const f = nameKey(first)
      const l = nameKey(last) || full.split(' ').slice(1).join(' ')
      for (const alt of NICKS.get(f) || []) {
        const h = pickOne(byName.get(`${alt} ${l}`), teamId, pos)
        if (h) return h
      }
      // last name on his team at his position, when only one fits (initials, nicknames)
      if (teamId && l) {
        const fam = posFamily(pos)
        const cands = (byLast.get(l) || []).filter((p) => String(p.teamId) === String(teamId) && (!fam || posFamily(p.pos) === fam) && (!f || nameKey(p.name)[0] === f[0]))
        if (cands.length === 1) return cands[0]
      }
      return null
    },
  }
}

/**
 * Our game for a RotoWire game: the same two teams, within a day and a half of the time it lists
 * (a rematch weeks apart never matches). home/away: our team ids; at: its time (ms or ISO).
 */
export function findGame(games, { home, away, at }) {
  const t = typeof at === 'number' ? at : Date.parse(at || '')
  let best = null
  for (const g of games || []) {
    const ids = [g.home?.id, g.away?.id].map(String)
    const both = home && away ? ids.includes(String(home)) && ids.includes(String(away)) : ids.includes(String(home || away))
    if (!both) continue
    const gap = Number.isFinite(t) ? Math.abs(Date.parse(g.date) - t) : 0
    if (gap > 36 * 3_600_000) continue
    if (!best || gap < best.gap) best = { g, gap }
  }
  return best?.g || null
}
