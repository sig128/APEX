// Tendencies from nflverse: how each offense plays (how often it throws compared with what the
// situation calls for, how fast it runs plays, what it does in the red zone, who calls it) and
// how each player is used (his share of the targets, carries, red-zone looks and snaps, this
// season and lately). Keyed by ESPN ids and abbreviations, the way the rest of the app is.
import { round } from '../../lib/util.js'
import { FILES } from './source.js'

// nflverse's team abbreviations where ESPN's differ
const TEAM = { LA: 'LAR', WAS: 'WSH', LV: 'LV', JAC: 'JAX', STL: 'LAR', SD: 'LAC', OAK: 'LV' }
export const espnTeam = (a) => TEAM[a] || a
const SKILL = new Set(['QB', 'RB', 'FB', 'WR', 'TE'])
const RECENT = 4
const RECENT_SNAPS = 3

const num = (v) => {
  if (v === '' || v == null || v === 'NA') return null
  const x = Number(v)
  return Number.isFinite(x) ? x : null
}
const n0 = (v) => num(v) ?? 0
const col = (name) => Object.fromEntries(FILES[name].cols.map((c, i) => [c, i]))
const ratio = (a, b) => (b > 0 ? a / b : null)
const r3 = (x) => (x == null ? null : round(x, 3))
const r1 = (x) => (x == null ? null : round(x, 1))
const sumOf = (list, k) => list.reduce((s, x) => s + (x[k] || 0), 0)
const lastN = (list, k) => list.slice(-k)

/** 1 for the highest value (or lowest with asc), among teams that have one. */
function rankBy(teams, key, { asc = false } = {}) {
  const list = Object.entries(teams)
    .filter(([, t]) => t[key] != null)
    .sort((a, b) => (asc ? a[1][key] - b[1][key] : b[1][key] - a[1][key]))
  const out = {}
  list.forEach(([abbr], i) => (out[abbr] = i + 1))
  return out
}

export function buildTendencies(data, { season, now = Date.now() } = {}) {
  const P = col('players')
  const PW = col('playerWeeks')
  const TW = col('teamWeeks')
  const SN = col('snaps')
  const PB = col('pbp')

  // ---- ids: nflverse's (GSIS) and Pro Football Reference's, to ESPN's ----
  const byGsis = new Map()
  const byPfr = new Map()
  for (const r of data.players || []) {
    const espn = r[P.espn_id]
    if (!espn || !/^\d+$/.test(espn)) continue
    const last = num(r[P.last_season])
    if (last != null && last < season - 1) continue
    if (r[P.gsis_id]) byGsis.set(r[P.gsis_id], espn)
    if (r[P.pfr_id]) byPfr.set(r[P.pfr_id], espn)
  }

  // ---- each team's games: volume (attempts, carries, targets) ----
  const teamGame = new Map() // `${team}:${game}` -> totals
  const teamGames = new Map() // team -> [game totals] by week
  let through = 0
  for (const r of data.teamWeeks || []) {
    if (r[TW.season_type] !== 'REG' || num(r[TW.season]) !== season) continue
    const team = espnTeam(r[TW.team])
    const g = {
      game: r[TW.game_id],
      week: n0(r[TW.week]),
      opp: espnTeam(r[TW.opponent_team]),
      att: n0(r[TW.attempts]),
      cmp: n0(r[TW.completions]),
      sacks: n0(r[TW.sacks_suffered]),
      car: n0(r[TW.carries]),
      tgt: n0(r[TW.targets]),
      passYds: n0(r[TW.passing_yards]),
      rushYds: n0(r[TW.rushing_yards]),
      air: n0(r[TW.receiving_air_yards]),
    }
    through = Math.max(through, g.week)
    teamGame.set(`${team}:${g.game}`, g)
    if (!teamGames.has(team)) teamGames.set(team, [])
    teamGames.get(team).push(g)
  }
  for (const list of teamGames.values()) list.sort((a, b) => a.week - b.week)

  // ---- play by play: how each offense plays, what defenses face, red-zone looks ----
  const off = new Map() // team -> per game { plays, pass, proe, proeN, neutral, neutralPass, rz, rzPass, paceSum, paceN, noHuddle }
  const def = new Map() // team -> per game { plays, pass, proe, proeN }
  const coach = new Map() // team -> { week, name }
  const rz = new Map() // gsis -> per game { rzTgt, rzCar, glCar }
  const teamRz = new Map() // `${team}:${game}` -> { tgt, car, gl }
  const per = (m, team, game, week, init) => {
    if (!m.has(team)) m.set(team, new Map())
    const t = m.get(team)
    if (!t.has(game)) t.set(game, { week, ...init() })
    return t.get(game)
  }
  const offInit = () => ({ plays: 0, pass: 0, proe: 0, proeN: 0, neutral: 0, neutralPass: 0, rz: 0, rzPass: 0, paceSum: 0, paceN: 0, noHuddle: 0 })
  const defInit = () => ({ plays: 0, pass: 0, proe: 0, proeN: 0 })
  let prev = null
  for (const r of data.pbp || []) {
    if (r[PB.season_type] !== 'REG') continue
    const game = r[PB.game_id]
    const week = n0(r[PB.week])
    const pt = r[PB.play_type]
    const isPass = r[PB.pass] === '1'
    const isRush = r[PB.rush] === '1'
    const posteam = r[PB.posteam]
    if (!posteam || (pt !== 'pass' && pt !== 'run') || (!isPass && !isRush) || r[PB.two_point_attempt] === '1') {
      prev = null
      continue
    }
    const team = espnTeam(posteam)
    const opp = espnTeam(r[PB.defteam])
    through = Math.max(through, week)
    const o = per(off, team, game, week, offInit)
    const d = per(def, opp, game, week, defInit)
    o.plays++
    d.plays++
    if (isPass) {
      o.pass++
      d.pass++
    }
    const oe = num(r[PB.pass_oe])
    if (oe != null) {
      o.proe += oe
      o.proeN++
      d.proe += oe
      d.proeN++
    }
    const wp = num(r[PB.wp])
    const down = num(r[PB.down])
    const qtr = num(r[PB.qtr])
    const half = num(r[PB.half_seconds_remaining])
    const neutral = wp != null && wp >= 0.2 && wp <= 0.8 && (down === 1 || down === 2) && qtr != null && qtr <= 3 && half != null && half > 120
    if (neutral) {
      o.neutral++
      if (isPass) o.neutralPass++
    }
    if (r[PB.no_huddle] === '1') o.noHuddle++
    // pace: seconds from the last snap, same drive, both neutral
    const gsr = num(r[PB.game_seconds_remaining])
    if (prev && prev.game === game && prev.drive === r[PB.drive] && prev.team === team && prev.neutral && neutral && gsr != null) {
      const dt = prev.gsr - gsr
      if (dt >= 8 && dt <= 60) {
        o.paceSum += dt
        o.paceN++
      }
    }
    prev = { game, drive: r[PB.drive], team, neutral, gsr }
    // the red zone
    const yl = num(r[PB.yardline_100])
    if (yl != null && yl <= 20) {
      o.rz++
      if (isPass) o.rzPass++
      const tr = teamRz.get(`${team}:${game}`) || { tgt: 0, car: 0, gl: 0 }
      const rec = r[PB.receiver_player_id]
      const rush = r[PB.rusher_player_id]
      if (isPass && rec && rec !== 'NA') {
        tr.tgt++
        const p = per(rz, rec, game, week, () => ({ rzTgt: 0, rzCar: 0, glCar: 0 }))
        p.rzTgt++
      }
      if (isRush && rush && rush !== 'NA') {
        tr.car++
        const p = per(rz, rush, game, week, () => ({ rzTgt: 0, rzCar: 0, glCar: 0 }))
        p.rzCar++
        if (yl <= 5) {
          tr.gl++
          p.glCar++
        }
      }
      teamRz.set(`${team}:${game}`, tr)
    }
    const name = posteam === r[PB.home_team] ? r[PB.home_coach] : r[PB.away_coach]
    if (name && name !== 'NA' && (!coach.has(team) || coach.get(team).week <= week)) coach.set(team, { week, name })
  }

  // ---- teams ----
  const teams = {}
  const abbrs = new Set([...teamGames.keys(), ...off.keys()])
  for (const abbr of abbrs) {
    const tg = teamGames.get(abbr) || []
    const og = [...(off.get(abbr)?.values() || [])].sort((a, b) => a.week - b.week)
    const dg = [...(def.get(abbr)?.values() || [])].sort((a, b) => a.week - b.week)
    if (!og.length && !tg.length) continue
    const recent = lastN(og, RECENT)
    const tRecent = lastN(tg, RECENT)
    const games = Math.max(og.length, tg.length)
    const db = (list) => sumOf(list, 'att') + sumOf(list, 'sacks')
    teams[abbr] = {
      coach: coach.get(abbr)?.name || null,
      games,
      // offensive plays (passes and runs) a game
      playsPg: r1(ratio(sumOf(og, 'plays'), og.length)),
      playsL4: r1(ratio(sumOf(recent, 'plays'), recent.length)),
      passRate: r3(ratio(sumOf(og, 'pass'), sumOf(og, 'plays'))),
      passRateL4: r3(ratio(sumOf(recent, 'pass'), sumOf(recent, 'plays'))),
      // dropbacks over what the down, distance, score and clock would predict (percentage points)
      proe: r1(ratio(sumOf(og, 'proe'), sumOf(og, 'proeN'))),
      proeL4: r1(ratio(sumOf(recent, 'proe'), sumOf(recent, 'proeN'))),
      neutral: r3(ratio(sumOf(og, 'neutralPass'), sumOf(og, 'neutral'))),
      // seconds between snaps when the game is close
      pace: r1(ratio(sumOf(og, 'paceSum'), sumOf(og, 'paceN'))),
      noHuddle: r3(ratio(sumOf(og, 'noHuddle'), sumOf(og, 'plays'))),
      rzPg: r1(ratio(sumOf(og, 'rz'), og.length)),
      rzPass: r3(ratio(sumOf(og, 'rzPass'), sumOf(og, 'rz'))),
      // volume, from the box scores
      dbPg: r1(ratio(db(tg), tg.length)),
      dbL4: r1(ratio(db(tRecent), tRecent.length)),
      attPg: r1(ratio(sumOf(tg, 'att'), tg.length)),
      attL4: r1(ratio(sumOf(tRecent, 'att'), tRecent.length)),
      carPg: r1(ratio(sumOf(tg, 'car'), tg.length)),
      carL4: r1(ratio(sumOf(tRecent, 'car'), tRecent.length)),
      tgtPg: r1(ratio(sumOf(tg, 'tgt'), tg.length)),
      tgtL4: r1(ratio(sumOf(tRecent, 'tgt'), tRecent.length)),
      // what offenses do against this defense
      defPlaysPg: r1(ratio(sumOf(dg, 'plays'), dg.length)),
      defPassRate: r3(ratio(sumOf(dg, 'pass'), sumOf(dg, 'plays'))),
      defProe: r1(ratio(sumOf(dg, 'proe'), sumOf(dg, 'proeN'))),
    }
  }
  const ranks = {
    proe: rankBy(teams, 'proe'),
    pace: rankBy(teams, 'pace', { asc: true }),
    playsPg: rankBy(teams, 'playsPg'),
    rzPass: rankBy(teams, 'rzPass'),
    defProe: rankBy(teams, 'defProe'),
    defPlaysPg: rankBy(teams, 'defPlaysPg'),
  }
  for (const [abbr, t] of Object.entries(teams)) t.ranks = Object.fromEntries(Object.entries(ranks).map(([k, m]) => [k, m[abbr] ?? null]))

  // ---- players: their games for their current team ----
  const pGames = new Map() // gsis -> [games]
  for (const r of data.playerWeeks || []) {
    if (r[PW.season_type] !== 'REG' || num(r[PW.season]) !== season) continue
    const pos = r[PW.position]
    if (!SKILL.has(pos)) continue
    const id = r[PW.player_id]
    if (!pGames.has(id)) pGames.set(id, [])
    pGames.get(id).push({
      name: r[PW.player_display_name],
      pos,
      week: n0(r[PW.week]),
      game: r[PW.game_id],
      team: espnTeam(r[PW.team]),
      att: n0(r[PW.attempts]),
      cmp: n0(r[PW.completions]),
      passYds: n0(r[PW.passing_yards]),
      passTd: n0(r[PW.passing_tds]),
      sacks: n0(r[PW.sacks_suffered]),
      car: n0(r[PW.carries]),
      rushYds: n0(r[PW.rushing_yards]),
      rushTd: n0(r[PW.rushing_tds]),
      rec: n0(r[PW.receptions]),
      tgt: n0(r[PW.targets]),
      recYds: n0(r[PW.receiving_yards]),
      recTd: n0(r[PW.receiving_tds]),
      air: n0(r[PW.receiving_air_yards]),
      wopr: num(r[PW.wopr]),
    })
  }
  const snaps = new Map() // espn -> [{ week, team, pct }]
  for (const r of data.snaps || []) {
    if (r[SN.game_type] !== 'REG' || num(r[SN.season]) !== season) continue
    const espn = byPfr.get(r[SN.pfr_player_id])
    if (!espn) continue
    const pct = num(r[SN.offense_pct])
    if (pct == null || !(n0(r[SN.offense_snaps]) > 0)) continue
    if (!snaps.has(espn)) snaps.set(espn, [])
    snaps.get(espn).push({ week: n0(r[SN.week]), team: espnTeam(r[SN.team]), pct })
  }

  const players = {}
  // league-wide efficiency by position, to steady small samples
  const eff = { WR: { tgt: 0, rec: 0, recYds: 0 }, TE: { tgt: 0, rec: 0, recYds: 0 }, RB: { tgt: 0, rec: 0, recYds: 0, car: 0, rushYds: 0 }, QB: { att: 0, cmp: 0, passYds: 0, car: 0, rushYds: 0 } }
  for (const [gsis, list] of pGames) {
    const espn = byGsis.get(gsis)
    if (!espn) continue
    list.sort((a, b) => a.week - b.week)
    const cur = list[list.length - 1]
    // his games for the team he's on now (a trade starts his shares over)
    const mine = list.filter((g) => g.team === cur.team)
    const recent = lastN(mine, RECENT)
    const team = (g) => teamGame.get(`${g.team}:${g.game}`) || null
    const share = (games, k, tk) => {
      let a = 0
      let b = 0
      for (const g of games) {
        const t = team(g)
        if (!t || !(t[tk] > 0)) continue
        a += g[k]
        b += t[tk]
      }
      return b > 0 ? a / b : null
    }
    const rzOf = (games, k) => games.reduce((s, g) => s + (rz.get(gsis)?.get(g.game)?.[k] || 0), 0)
    const rzTeam = (games, k) => games.reduce((s, g) => s + (teamRz.get(`${g.team}:${g.game}`)?.[k] || 0), 0)
    const woprs = (games) => games.map((g) => g.wopr).filter((x) => x != null)
    const tot = (k, games = mine) => sumOf(games, k)
    const pos = cur.pos === 'FB' ? 'RB' : cur.pos
    const e = eff[pos]
    if (e) for (const k of Object.keys(e)) e[k] += tot(k)
    const sn = (snaps.get(espn) || []).filter((s) => s.team === cur.team).sort((a, b) => a.week - b.week)
    const snRecent = lastN(sn, RECENT_SNAPS)
    const g = mine.length
    players[espn] = {
      name: cur.name,
      team: cur.team,
      pos,
      games: g,
      // targets
      tgtPg: r1(ratio(tot('tgt'), g)),
      tgtL4: r1(ratio(tot('tgt', recent), recent.length)),
      tgtShare: r3(share(mine, 'tgt', 'tgt')),
      tgtShareL4: r3(share(recent, 'tgt', 'tgt')),
      airShare: r3(share(mine, 'air', 'air')),
      wopr: r3(ratio(woprs(mine).reduce((s, x) => s + x, 0), woprs(mine).length)),
      woprL4: r3(ratio(woprs(recent).reduce((s, x) => s + x, 0), woprs(recent).length)),
      catchRate: r3(ratio(tot('rec'), tot('tgt'))),
      ypt: r1(ratio(tot('recYds'), tot('tgt'))),
      // carries
      carPg: r1(ratio(tot('car'), g)),
      carL4: r1(ratio(tot('car', recent), recent.length)),
      carShare: r3(share(mine, 'car', 'car')),
      carShareL4: r3(share(recent, 'car', 'car')),
      ypc: r1(ratio(tot('rushYds'), tot('car'))),
      // passing (quarterbacks)
      attPg: r1(ratio(tot('att'), g)),
      attL4: r1(ratio(tot('att', recent), recent.length)),
      passShare: r3(share(mine, 'att', 'att')),
      ypa: r1(ratio(tot('passYds'), tot('att'))),
      cmpRate: r3(ratio(tot('cmp'), tot('att'))),
      // the red zone: his share of the team's looks there, and carries inside the 5
      rzTgtPg: r1(ratio(rzOf(mine, 'rzTgt'), g)),
      rzTgtShare: r3(ratio(rzOf(mine, 'rzTgt'), rzTeam(mine, 'tgt'))),
      rzCarPg: r1(ratio(rzOf(mine, 'rzCar'), g)),
      rzCarShare: r3(ratio(rzOf(mine, 'rzCar'), rzTeam(mine, 'car'))),
      glCarShare: r3(ratio(rzOf(mine, 'glCar'), rzTeam(mine, 'gl'))),
      tdPg: r3(ratio(tot('rushTd') + tot('recTd'), g)),
      // snaps (share of the offense's plays he was on the field for)
      snap: r3(ratio(sn.reduce((s, x) => s + x.pct, 0), sn.length)),
      snapL3: r3(ratio(snRecent.reduce((s, x) => s + x.pct, 0), snRecent.length)),
      lastWeek: cur.week,
    }
  }
  const league = {
    playsPg: r1(avg(Object.values(teams).map((t) => t.playsPg))),
    passRate: r3(avg(Object.values(teams).map((t) => t.passRate))),
    pace: r1(avg(Object.values(teams).map((t) => t.pace))),
    dbPg: r1(avg(Object.values(teams).map((t) => t.dbPg))),
    carPg: r1(avg(Object.values(teams).map((t) => t.carPg))),
    rzPass: r3(avg(Object.values(teams).map((t) => t.rzPass))),
    eff: Object.fromEntries(
      Object.entries(eff).map(([pos, e]) => [
        pos,
        { catchRate: r3(ratio(e.rec, e.tgt)), ypt: r1(ratio(e.recYds, e.tgt)), ypc: r1(ratio(e.rushYds, e.car)), ypa: r1(ratio(e.passYds, e.att)), cmpRate: r3(ratio(e.cmp, e.att)) },
      ]),
    ),
  }
  return { v: 1, season, through, at: now, source: 'nflverse', league, teams, players }
}

function avg(xs) {
  const v = xs.filter((x) => x != null)
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null
}
