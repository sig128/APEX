// The second layer on a prop: what the player's usage and his team's habits say, next to what his
// game logs say. From his share of the targets or carries (lately and on the season), how many
// plays his offense runs and how often it throws (and what offenses do against this defense), it
// projects his volume, then his number, and gives the chance of the bet's side. Its verdict:
// agree, against or neutral, with the few facts behind it.
import { normalOver } from '../../lib/stats.js'
import { clamp, round } from '../../lib/util.js'

const LEAN = 0.57 // the usage's chance for the side at which it backs the bet
const AGAINST = 0.45 // and under which it's against it
const has = (x) => x != null && Number.isFinite(x)
const blend = (season, recent, w = 0.5) => (!has(season) ? (has(recent) ? recent : null) : !has(recent) ? season : season * (1 - w) + recent * w)
const pct = (x) => `${Math.round(x * 100)}%`
const ord = (n) => {
  const s = ['th', 'st', 'nd', 'rd']
  const v = n % 100
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`
}
/** "the most", "2nd most": a team's rank in plain words. */
const ranked = (r, most) => (r === 1 ? `the ${most}` : `${ord(r)} ${most}`)
/** A rate steadied toward the position's when there's little behind it. */
const steady = (rate, n, prior, weight) => (has(rate) && n > 0 ? (rate * n + (prior ?? rate) * weight) / (n + weight) : prior ?? null)

// how each market reads off the volume
const MARKET = {
  rec: { kind: 'rec', noun: 'catches' },
  recYds: { kind: 'rec', noun: 'receiving yards' },
  rushAtt: { kind: 'rush', noun: 'carries' },
  rushYds: { kind: 'rush', noun: 'rushing yards' },
  rushRecYds: { kind: 'both', noun: 'rushing and receiving yards' },
  passAtt: { kind: 'pass', noun: 'pass attempts' },
  passCmp: { kind: 'pass', noun: 'completions' },
  passYds: { kind: 'pass', noun: 'passing yards' },
  passRushYds: { kind: 'pass', noun: 'passing and rushing yards' },
  anyTd: { kind: 'td', noun: 'touchdowns' },
  passTd: { kind: 'passTd', noun: 'touchdown passes' },
}
export const TENDENCY_MARKETS = Object.keys(MARKET)

/**
 * row: a prop row (player, market, line, side, sd); T: the tendencies (build.js). Returns
 * { v: 'agree' | 'against' | 'neutral', p, proj, notes: [{ tone, text }], through } or null when
 * the usage has nothing to say (another market, a player nflverse doesn't have, a new team).
 */
export function tendencyRead(row, T, { nick = () => null } = {}) {
  if (!T || row?.kind !== 'player' || !row.playerId) return null
  const m = MARKET[row.market]
  if (!m) return null
  const p = T.players?.[row.playerId]
  if (!p || !(p.games >= 2)) return null
  // traded since nflverse's last update: his shares belong to another offense
  if (row.teamAbbr && p.team !== row.teamAbbr) return null
  const tm = T.teams?.[p.team]
  if (!tm) return null
  const op = T.teams?.[row.oppAbbr] || null
  const L = T.league || {}
  const over = row.side !== 'u'
  const dir = over ? 1 : -1
  const notes = []
  const say = (tone, text, weight) => notes.push({ tone, text, weight })
  // "the Bengals" and "the Bengals’", or the abbreviation when the name isn't known
  const team = nick(p.team) ? `the ${nick(p.team)}` : p.team
  const teams = nick(p.team) ? `the ${nick(p.team)}’` : `${p.team}’s`
  const opp = nick(row.oppAbbr) ? `the ${nick(row.oppAbbr)}` : row.oppAbbr
  // a fact that favors more of the stat reads "for" an over and "against" an under
  const toneOf = (more) => (more === 0 ? 'info' : more * dir > 0 ? 'for' : 'against')

  // ---- the game's volume: his offense's habits, and what offenses do against this defense ----
  const histPlays = blend(tm.playsPg, tm.playsL4, 0.4)
  const histPass = blend(tm.passRate, tm.passRateL4, 0.4)
  const lgPlays = L.playsPg || histPlays
  const lgPass = L.passRate || histPass
  const projPlays = histPlays * Math.sqrt((op?.defPlaysPg || lgPlays) / lgPlays)
  const projPass = clamp(histPass + 0.5 * ((op?.defPassRate ?? lgPass) - lgPass), 0.35, 0.8)
  const passScale = (projPlays * projPass) / (histPlays * histPass)
  const runScale = (projPlays * (1 - projPass)) / (histPlays * (1 - histPass))
  const teamTgt = blend(tm.tgtPg, tm.tgtL4, 0.4) * passScale
  const teamCar = blend(tm.carPg, tm.carL4, 0.4) * runScale
  const teamAtt = blend(tm.attPg, tm.attL4, 0.4) * passScale

  // ---- his share of it, lately counting a little more ----
  const E = L.eff?.[p.pos] || {}
  const tgtN = (p.tgtPg || 0) * p.games
  const carN = (p.carPg || 0) * p.games
  const attN = (p.attPg || 0) * p.games
  const targets = teamTgt * (blend(p.tgtShare, p.tgtShareL4, 0.55) || 0)
  const carries = teamCar * (blend(p.carShare, p.carShareL4, 0.55) || 0)
  const attempts = teamAtt * (has(p.passShare) ? p.passShare : 0)
  const catchRate = steady(p.catchRate, tgtN, E.catchRate, 30)
  const ypt = steady(p.ypt, tgtN, E.ypt, 40)
  const ypc = steady(p.ypc, carN, E.ypc, 50)
  const ypa = steady(p.ypa, attN, E.ypa, 120)
  const cmpRate = steady(p.cmpRate, attN, E.cmpRate, 120)

  let proj = null
  let sd = has(row.sd) && row.sd > 0 ? row.sd : null
  const yards = (mean, cv) => {
    proj = mean
    sd = sd || Math.max(4, mean * cv)
  }
  const count = (mean) => {
    proj = mean
    sd = sd || Math.max(0.8, Math.sqrt(mean * 1.3))
  }
  switch (row.market) {
    case 'rec':
      if (has(catchRate)) count(targets * catchRate)
      break
    case 'recYds':
      if (has(ypt)) yards(targets * ypt, 0.6)
      break
    case 'rushAtt':
      count(carries)
      break
    case 'rushYds':
      if (has(ypc)) yards(carries * ypc, 0.45)
      break
    case 'rushRecYds':
      if (has(ypc) || has(ypt)) yards(carries * (ypc || 0) + targets * (ypt || 0), 0.4)
      break
    case 'passAtt':
      if (attempts > 5) count(attempts)
      break
    case 'passCmp':
      if (attempts > 5 && has(cmpRate)) count(attempts * cmpRate)
      break
    case 'passYds':
      if (attempts > 5 && has(ypa)) yards(attempts * ypa, 0.27)
      break
    case 'passRushYds':
      if (attempts > 5 && has(ypa)) yards(attempts * ypa + carries * (ypc || 0), 0.26)
      break
    default:
      break
  }

  // ---- the verdict ----
  let pSide = null
  let v = 'neutral'
  if (proj != null && has(row.line)) {
    const pOver = clamp(normalOver(proj, sd, row.line), 0.02, 0.98)
    pSide = over ? pOver : 1 - pOver
    v = pSide >= LEAN ? 'agree' : pSide <= AGAINST ? 'against' : 'neutral'
    // the volume itself (carries, attempts) needs no "on about"
    const vol =
      row.market === 'rushAtt' || row.market === 'passAtt'
        ? ''
        : m.kind === 'rec'
          ? ` on about ${round(targets, 1)} targets`
          : m.kind === 'rush'
            ? ` on about ${round(carries, 1)} carries`
            : m.kind === 'both'
              ? ` on about ${round(carries, 1)} carries and ${round(targets, 1)} targets`
              : ` on about ${round(attempts, 1)} attempts`
    const tone = v === 'agree' ? 'for' : v === 'against' ? 'against' : 'info'
    say(tone, `His usage projects ${round(proj, 1)} ${m.noun}${vol}, against a line of ${row.line}.`, 3)
  }

  // ---- red zone and touchdowns ----
  if (m.kind === 'td' && over) {
    const rzc = p.rzCarShare || 0
    const rzt = p.rzTgtShare || 0
    const gl = p.glCarShare || 0
    if ((p.pos === 'RB' && rzc >= 0.45 && gl >= 0.45) || ((p.pos === 'WR' || p.pos === 'TE') && rzt >= 0.25)) v = 'agree'
    else if (rzc < 0.15 && rzt < 0.1) v = 'against'
    if (rzc >= 0.2) say(rzc >= 0.45 ? 'for' : 'info', `Gets ${pct(rzc)} of ${teams} red-zone carries${gl >= 0.3 ? ` and ${pct(gl)} of the ones inside the 5` : ''}.`, 2)
    if (rzt >= 0.1) say(rzt >= 0.25 ? 'for' : 'info', `Gets ${pct(rzt)} of ${teams} red-zone targets (${p.rzTgtPg} a game).`, 2)
    if (rzc < 0.15 && rzt < 0.1) say('against', `Few red-zone looks: ${pct(rzt)} of the targets and ${pct(rzc)} of the carries there.`, 2)
    if (has(tm.rzPg)) say(toneOf(tm.rzPg >= 11 ? 1 : tm.rzPg <= 8 ? -1 : 0), `${team[0].toUpperCase()}${team.slice(1)} run ${tm.rzPg} plays a game inside the 20.`, 1)
  }
  if (m.kind === 'passTd' && has(tm.rzPass) && tm.ranks?.rzPass) {
    const r = tm.ranks.rzPass
    if (r <= 8 || r >= 25) say(toneOf(r <= 8 ? 1 : -1), `${team[0].toUpperCase()}${team.slice(1)} throw on ${pct(tm.rzPass)} of red-zone plays (${r <= 8 ? ranked(r, 'most') : ranked(33 - r, 'least')} in the league).`, 2)
  }

  // ---- his role, lately ----
  if (m.kind === 'rec' || m.kind === 'both') {
    const s = p.tgtShare
    const s4 = p.tgtShareL4
    if (has(s) && has(s4) && s > 0.05) {
      const d = s4 - s
      say(toneOf(Math.abs(d) >= 0.03 ? Math.sign(d) : 0), `Gets ${pct(s4)} of ${teams} targets over his last ${Math.min(4, p.games)} games (${pct(s)} on the season).`, Math.abs(d) >= 0.03 ? 2.5 : 1.5)
    }
  }
  if (m.kind === 'rush' || m.kind === 'both') {
    const s = p.carShare
    const s4 = p.carShareL4
    if (has(s) && has(s4) && s > 0.05) {
      const d = s4 - s
      say(toneOf(Math.abs(d) >= 0.05 ? Math.sign(d) : 0), `Gets ${pct(s4)} of ${teams} carries lately (${pct(s)} on the season).`, Math.abs(d) >= 0.05 ? 2.5 : 1.5)
    }
  }
  if (has(p.snap) && has(p.snapL3) && m.kind !== 'pass' && m.kind !== 'passTd') {
    const d = p.snapL3 - p.snap
    if (d <= -0.1) say(toneOf(-1), `On the field for ${pct(p.snapL3)} of snaps over the last 3, down from ${pct(p.snap)}.`, 2.5)
    else if (d >= 0.1) say(toneOf(1), `On the field for ${pct(p.snapL3)} of snaps over the last 3, up from ${pct(p.snap)}.`, 2.5)
  }

  // ---- the coaching: how his offense plays, and the defense it faces ----
  const passy = m.kind === 'rec' || m.kind === 'pass' || m.kind === 'passTd'
  if (has(tm.proe) && Math.abs(tm.proe) >= 3 && m.kind !== 'td') {
    const more = tm.proe > 0 ? 1 : -1
    const who = tm.coach && nick(p.team) ? `${tm.coach}’s ${nick(p.team)}` : `${team[0].toUpperCase()}${team.slice(1)}`
    const rank = tm.ranks?.proe
    const text = `${who} throw ${Math.abs(round(tm.proe, 1))}% ${tm.proe > 0 ? 'more' : 'less'} than the down, distance and score call for${rank ? ` (${tm.proe > 0 ? ranked(rank, 'most pass-heavy offense') : ranked(33 - rank, 'least pass-heavy offense')})` : ''}.`
    if (passy || m.kind === 'rush') say(toneOf(passy ? more : -more), text, Math.abs(tm.proe) >= 6 ? 2 : 1.2)
  }
  if (op && has(op.defPlaysPg) && op.ranks?.defPlaysPg && m.kind !== 'td' && m.kind !== 'passTd') {
    const r = op.ranks.defPlaysPg
    if (r <= 5) say(toneOf(1), `Offenses run ${op.defPlaysPg} plays a game against ${opp} (${ranked(r, 'most')}), so there’s more volume to go around.`, 1.5)
    else if (r >= 28) say(toneOf(-1), `Offenses run only ${op.defPlaysPg} plays a game against ${opp} (${ranked(33 - r, 'fewest')}).`, 1.5)
  }
  if (op && has(op.defProe) && Math.abs(op.defProe) >= 3 && (passy || m.kind === 'rush')) {
    const more = op.defProe > 0 ? 1 : -1
    say(toneOf(passy ? more : -more), `Teams ${op.defProe > 0 ? 'throw' : 'run'} more than expected against ${opp} (${Math.abs(round(op.defProe, 1))}% ${op.defProe > 0 ? 'more' : 'fewer'} dropbacks than the situations call for).`, 1.3)
  }

  // the projection first, then what pulls hardest either way
  const top = notes.sort((a, b) => b.weight - a.weight).slice(0, 4)
  return {
    v,
    p: pSide == null ? null : round(pSide, 3),
    proj: proj == null ? null : round(proj, 1),
    notes: top.map(({ tone, text }) => ({ tone, text })),
    through: T.through,
  }
}
