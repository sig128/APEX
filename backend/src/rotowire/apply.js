// RotoWire's feeds turned into what the board reads, keyed by our ids: each player's status,
// practice days and game-day status, each game's forecast, each player's projected stats, and
// his news. Pure functions: the engine calls them when a feed or the rosters change.
import { teamIndex, playerIndex, findGame } from './match.js'
import { normalStatus } from './parse.js'
import { injurySeverity } from '../providers/espn/normalize.js'

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const dayOf = (date) => {
  const d = new Date(`${String(date).slice(0, 10)}T12:00:00Z`)
  return Number.isNaN(d.getTime()) ? '' : DAY[d.getUTCDay()]
}
const words = (...xs) => xs.filter(Boolean).join(' ')

/** "Hamstring strain (left)" from the parts RotoWire gives. */
export function injuryDetail(p) {
  const what = words(p.type || p.location, p.detail && p.detail !== p.type ? String(p.detail).toLowerCase() : null)
  const side = p.side && !/not specified/i.test(p.side) ? ` (${String(p.side).toLowerCase()})` : ''
  return what ? `${what}${side}` : null
}

/**
 * data: { injuries, practice, inactives, weather, projections, news } as the layer keeps them;
 * players, teams, games: the warehouse's. Returns maps by our ids, and how much matched.
 */
export function buildOverlay({ league, data = {}, players, teams, games, now = Date.now() }) {
  const tIdx = teamIndex(teams, league)
  const pIdx = playerIndex(players)
  const seen = { injuries: [0, 0], practice: [0, 0], inactives: [0, 0], weather: [0, 0], projections: [0, 0], news: [0, 0] }
  const find = (feed, p, teamCode = p.team) => {
    const m = pIdx.find({ first: p.first, last: p.last, name: p.name, teamId: tIdx.resolve(teamCode), pos: p.pos })
    seen[feed][m ? 0 : 1]++
    return m
  }

  const injuries = new Map()
  for (const p of data.injuries?.list || []) {
    const status = normalStatus(p.status)
    if (!status) continue
    const m = find('injuries', p)
    if (!m) continue
    injuries.set(String(m.id), { status, detail: injuryDetail(p), returnDate: p.returnDate || null })
  }

  // practice days this week, oldest first: [{ date, day, status }]. Only the days leading up to
  // his team's next game count (last week's Friday says nothing about this Sunday).
  const nextAt = new Map()
  for (const g of games || []) {
    if (g.status?.state === 'post') continue
    const t = Date.parse(g.date)
    if (!Number.isFinite(t)) continue
    for (const id of [g.home?.id, g.away?.id]) if (id && (!nextAt.has(String(id)) || t < nextAt.get(String(id)))) nextAt.set(String(id), t)
  }
  const practice = new Map()
  const days = Object.entries(data.practice?.days || {}).sort(([a], [b]) => a.localeCompare(b))
  for (const [date, list] of days) {
    const at = Date.parse(`${String(date).slice(0, 10)}T12:00:00Z`)
    for (const p of list || []) {
      const m = find('practice', p)
      if (!m) continue
      const kick = nextAt.get(String(m.teamId))
      if (!kick || !Number.isFinite(at) || at > kick || kick - at > 6.5 * 86_400_000) continue
      const k = String(m.id)
      if (!practice.has(k)) practice.set(k, [])
      practice.get(k).push({ date, day: dayOf(date), status: p.status })
    }
  }

  // game day: who's inactive, who's cleared (games on our slate only)
  const gameday = new Map()
  for (const g of data.inactives?.games || []) {
    const game = findGame(games, { home: tIdx.resolve(g.home), away: tIdx.resolve(g.away), at: g.at })
    if (!game) continue
    if (game.status?.state === 'post') continue
    for (const t of g.teams || []) {
      for (const p of t.players || []) {
        const m = find('inactives', p, t.code)
        if (m) gameday.set(String(m.id), { active: Boolean(p.active), gameId: String(game.id) })
      }
    }
  }

  const weather = new Map()
  for (const g of data.weather?.games || []) {
    if (!g.weather) continue
    const game = findGame(games, { home: tIdx.resolve(g.home), away: tIdx.resolve(g.away), at: g.at })
    seen.weather[game ? 0 : 1]++
    if (game) weather.set(String(game.id), { ...g.weather, at: data.weather.at || null })
  }

  const projections = new Map()
  for (const p of data.projections?.players || []) {
    const m = find('projections', p)
    if (m) projections.set(String(m.id), p.markets)
  }

  // news: each player's latest (newest first), and the slate's
  const news = new Map()
  const latest = []
  const onSlate = new Set((games || []).filter((g) => g.status?.state !== 'post').flatMap((g) => [g.home?.id, g.away?.id]).filter(Boolean).map(String))
  const items = [...(data.news?.list || [])].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))
  for (const u of items) {
    const m = u.name || u.rwId ? find('news', u) : null
    if (!m) continue
    const item = { id: u.id, at: Date.parse(u.at) || null, priority: u.priority, headline: u.headline, notes: u.notes, analysis: u.analysis, injury: u.injury ? normalStatus(u.injury) : null, playerId: String(m.id) }
    const k = String(m.id)
    if (!news.has(k)) news.set(k, [])
    if (news.get(k).length < 5) news.get(k).push(item)
    if (onSlate.has(String(m.teamId)) && latest.length < 60) latest.push(item)
  }

  const matched = Object.fromEntries(Object.entries(seen).map(([k, [hit, miss]]) => [k, { matched: hit, missed: miss }]))
  return { injuries, practice, gameday, weather, projections, news, latest, matched, at: now }
}

/**
 * The injury report the board reads: ESPN's lists by team, with RotoWire's on top. RotoWire's
 * status wins where the two differ and adds players ESPN doesn't list; on game day an inactive
 * player is out and an active one comes off the report. Lists are new objects (ESPN's stay as
 * they came).
 */
export function mergeInjuries(espn, rw, players, teamAbbr = () => '') {
  const out = new Map()
  for (const [tid, list] of espn) out.set(tid, (list || []).map((i) => ({ ...i })))
  const listFor = (tid) => {
    if (!out.has(tid)) out.set(tid, [])
    return out.get(tid)
  }
  const entry = (pid, p, tid) => ({ athleteId: pid, name: p?.name || '', short: p?.short || p?.name || '', pos: p?.pos || '', teamId: tid, teamAbbr: teamAbbr(tid), status: '', code: '', detail: '', returnDate: null, date: null })
  for (const [pid, r] of rw?.injuries || []) {
    const p = players.get(pid)
    const tid = p?.teamId ? String(p.teamId) : null
    if (!tid) continue
    const list = listFor(tid)
    let cur = list.find((i) => String(i.athleteId) === pid)
    if (!cur) {
      cur = entry(pid, p, tid)
      list.push(cur)
    } else if (cur.status && cur.status !== r.status) cur.espnStatus = cur.status
    cur.status = r.status
    if (r.detail) cur.detail = r.detail
    if (r.returnDate) cur.returnDate = r.returnDate
    cur.source = 'rotowire'
  }
  for (const [pid, x] of rw?.gameday || []) {
    const p = players.get(pid)
    const tid = p?.teamId ? String(p.teamId) : null
    if (!tid) continue
    const list = listFor(tid)
    const i = list.findIndex((e) => String(e.athleteId) === pid)
    if (x.active) {
      // he's playing: whatever the week's report said, he's off it today
      if (i >= 0) list.splice(i, 1)
      continue
    }
    const cur = i >= 0 ? list[i] : entry(pid, p, tid)
    if (i < 0) list.push(cur)
    if (cur.status && injurySeverity(cur.status) !== 'out') cur.espnStatus = cur.espnStatus || cur.status
    cur.status = 'Out'
    cur.detail = cur.detail ? `Inactive, ${cur.detail}` : 'Inactive'
    cur.inactive = true
    cur.source = 'rotowire'
  }
  return out
}

/** "DNP Wed, Limited Thu, Full Fri". */
export function practiceText(days) {
  if (!days?.length) return ''
  return days.map((d) => `${d.status}${d.day ? ` ${d.day}` : ''}`).join(', ')
}
