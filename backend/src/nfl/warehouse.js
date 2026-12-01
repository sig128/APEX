// In-memory state for the current NFL week, plus snapshot/restore for the persistent store.
import { injurySeverity } from '../providers/espn/normalize.js'
import { mergeInjuries } from '../rotowire/apply.js'

// what a saved roster holds: 2 = each player's bio (size, age, years in, school) for the lineup card
export const ROSTER_V = 2

export function createWarehouse() {
  const w = {
    version: 0,
    aVersion: 0, // bumps when anything the prop analytics read changes (not live box scores)
    season: null,
    seasonType: null,
    week: null,
    games: new Map(),
    summaries: new Map(), // id -> { data, at }
    teams: new Map(),
    rosters: new Map(), // teamId -> { at }
    players: new Map(),
    schedules: new Map(), // teamId -> { games, at, season }
    logs: new Map(), // playerId -> rows (all loaded seasons, oldest first)
    logMeta: new Map(), // playerId -> { [season]: fetchedAt }
    lines: new Map(), // gameId -> { props, at }
    prices: new Map(), // `${playerId}:${market}:${line}` -> { over, under, yes, book }
    injuries: new Map(), // teamId -> [{ athleteId, status, ... }] as ESPN has them (allInjuries() is what the board reads)
    // RotoWire's layer by our ids (see rotowire/apply.js): statuses, game-day inactives, practice
    // days, forecasts, projected stats, news. Empty without a key.
    rw: { injuries: new Map(), gameday: new Map(), practice: new Map(), weather: new Map(), projections: new Map(), news: new Map(), latest: [], matched: null, at: 0, sig: '' },
    at: {}, // task -> last success time
    dirty: new Set(),
  }

  w.bump = (what) => {
    w.version++
    if (what !== 'live') w.aVersion++
    if (what) w.dirty.add(what)
  }

  w.teamAbbr = (id) => w.teams.get(String(id))?.abbr || ''

  w.setScoreboard = (sb, at = Date.now()) => {
    let changed = false
    if (sb.season && sb.season !== w.season) w.season = sb.season
    if (sb.seasonType) w.seasonType = sb.seasonType
    if (sb.week && sb.week !== w.week) {
      w.week = sb.week
      changed = true
    }
    const ids = new Set(sb.games.map((g) => g.id))
    for (const id of [...w.games.keys()]) {
      if (!ids.has(id)) {
        w.games.delete(id)
        changed = true
      }
    }
    const transitions = []
    let structural = changed
    for (const g of sb.games) {
      const prev = w.games.get(g.id)
      const sig = gameSig(g)
      if (!prev || prev._sig !== sig) {
        changed = true
        if (!prev || prev.status.state !== g.status.state || prev.date !== g.date) structural = true
        if (prev && prev.status.state !== g.status.state) transitions.push({ id: g.id, from: prev.status.state, to: g.status.state })
        for (const t of [g.home, g.away]) if (t && !w.teams.has(t.id)) w.teams.set(t.id, { id: t.id, abbr: t.abbr, name: t.name, short: t.short, nick: t.nick, color: t.color, alt: t.alt, logo: t.logo })
        w.games.set(g.id, { ...g, _sig: sig })
      }
    }
    w.at.scoreboard = at
    // Scores and clocks only move live views; new games or state changes move the analytics too.
    if (changed) w.bump(structural ? 'core' : 'live')
    return { changed, transitions }
  }

  w.setTeams = (list, at = Date.now()) => {
    for (const t of list) w.teams.set(t.id, { ...(w.teams.get(t.id) || {}), ...t })
    w.at.teams = at
    w.bump('core')
  }

  w.setRoster = (teamId, list, at = Date.now()) => {
    for (const p of list) {
      const prev = w.players.get(p.id)
      w.players.set(p.id, { ...(prev || {}), ...p })
    }
    w.rosters.set(String(teamId), { at, size: list.length, v: ROSTER_V })
    w.bump('rosters')
  }

  w.setSchedule = (teamId, games, season, at = Date.now()) => {
    w.schedules.set(String(teamId), { games, season, at })
    w.bump('schedules')
  }

  w.setSummary = (id, data, at = Date.now()) => {
    const prev = w.summaries.get(String(id))?.data
    w.summaries.set(String(id), { data, at })
    // Only injury news moves the prop analytics; box scores and clocks are live-only changes.
    const injSig = (d) => (d?.injuries || []).map((i) => `${i.athleteId}:${i.status}`).sort().join('|')
    const moved = !prev || injSig(prev) !== injSig(data)
    if (data?.injuries) {
      const byTeam = new Map()
      for (const i of data.injuries) {
        if (!byTeam.has(i.teamId)) byTeam.set(i.teamId, [])
        byTeam.get(i.teamId).push(i)
      }
      for (const [tid, list] of byTeam) w.injuries.set(tid, list)
    }
    // players seen in a live box score but missing from rosters (call-ups) still need a name
    for (const p of Object.values(data?.players || {})) {
      if (!w.players.has(p.id)) w.players.set(p.id, { id: p.id, name: p.name, short: p.short, pos: '', teamId: p.teamId, jersey: p.jersey, headshot: `https://a.espncdn.com/i/headshots/nfl/players/full/${p.id}.png` })
    }
    w.bump(moved && data?.status?.state !== 'in' ? 'core' : 'live')
  }

  w.setLogs = (playerId, season, rows, at = Date.now()) => {
    const pid = String(playerId)
    const other = (w.logs.get(pid) || []).filter((r) => r.season !== Number(season))
    const merged = other.concat(rows.map((r) => ({ ...r, season: Number(season) }))).sort((a, b) => String(a.date).localeCompare(String(b.date)))
    w.logs.set(pid, merged)
    const meta = w.logMeta.get(pid) || {}
    meta[season] = at
    w.logMeta.set(pid, meta)
    w.bump('logs')
  }

  /**
   * Prop lines for one game. Books pull markets in the last minutes before kickoff; with
   * keepMissing the lines that vanished stay (they are the closing lines the live tracker and
   * graded picks are measured against), and an empty reply never wipes a game's board.
   */
  w.setLines = (gameId, propsIn, at = Date.now(), { keepMissing = false } = {}) => {
    const prev = w.lines.get(String(gameId))
    let props = propsIn
    if (prev?.props?.length && (!props.length || keepMissing)) {
      const k = (p) => `${p.athleteId || p.teamId}:${p.market}`
      const have = new Set(props.map(k))
      props = props.concat(prev.props.filter((p) => !have.has(k(p))))
    }
    const sig = props.map((p) => `${p.athleteId || p.teamId}:${p.market}:${p.line}`).sort().join('|')
    w.lines.set(String(gameId), { props, at, sig })
    if (!prev || prev.sig !== sig) {
      w.bump('core')
      return true
    }
    return false
  }

  /**
   * Prices for the analytics: ESPN's (DraftKings, for the sports that carry them) under the
   * odds feed's multi-book prices. Line shopping picks the best price per side across books.
   */
  let priceMemo = null
  w.priceMap = () => {
    const key = `${w.aVersion}`
    if (priceMemo?.key === key) return priceMemo.map
    const map = new Map()
    const dec = (a) => (a > 0 ? 1 + a / 100 : 1 + 100 / -a)
    for (const l of w.lines.values()) {
      for (const p of l.props || []) {
        if (!p.prices) continue
        const subject = p.athleteId || (p.teamId ? `t${p.teamId}` : null)
        if (!subject) continue
        for (const [line, x] of Object.entries(p.prices)) {
          map.set(`${subject}:${p.market}:${Number(line)}`, { books: { draftkings: { over: x.over ?? null, under: x.under ?? null, yes: x.yes ?? null } } })
        }
      }
    }
    for (const [k, v] of w.prices || []) {
      const cur = map.get(k)
      // a feed entry without a per-book breakdown is its headline book's price
      const own = v.books && Object.keys(v.books).length ? v.books : { [v.book || 'book']: { over: v.over ?? null, under: v.under ?? null, yes: v.yes ?? null } }
      map.set(k, { ...v, books: { ...(cur?.books || {}), ...own } })
    }
    for (const v of map.values()) {
      const order = Object.keys(v.books)
      const head = v.books.draftkings && (v.books.draftkings.over != null || v.books.draftkings.yes != null) ? 'draftkings' : order.find((b) => v.books[b].over != null && v.books[b].under != null) || order[0]
      const h = v.books[head] || {}
      v.book = head
      v.over = h.over ?? null
      v.under = h.under ?? null
      v.yes = h.yes ?? null
      v.best = {}
      for (const side of ['over', 'under', 'yes']) {
        let top = null
        for (const b of order) {
          const a = v.books[b][side]
          if (a == null) continue
          if (!top || dec(a) > dec(top.price)) top = { price: a, book: b }
        }
        if (top) v.best[side] = top
      }
    }
    priceMemo = { key, map }
    return map
  }

  /**
   * The injury report the board reads, team by team: ESPN's, with RotoWire's statuses and
   * game-day inactives on top when the RotoWire layer is on (rebuilt when the analytics move).
   */
  let merged = null
  w.allInjuries = () => {
    if (!w.rw.injuries.size && !w.rw.gameday.size) return w.injuries
    if (merged?.v === w.aVersion && merged.src === w.injuries) return merged.map
    merged = { v: w.aVersion, src: w.injuries, map: mergeInjuries(w.injuries, w.rw, w.players, w.teamAbbr) }
    return merged.map
  }

  /** This week's practice days for a player (RotoWire, NFL): [{ date, day, status }], oldest first. */
  w.practiceOf = (playerId) => w.rw.practice.get(String(playerId)) || null
  /** RotoWire's forecast for a game (NFL), or null. */
  w.weatherOf = (gameId) => w.rw.weather.get(String(gameId)) || null
  /** RotoWire's projected stats for a player this week, by market, or null. */
  w.outsideOf = (playerId) => w.rw.projections.get(String(playerId)) || null

  /**
   * RotoWire's layer, rebuilt (rotowire/apply.js buildOverlay). The analytics move only when
   * something they read changed; the news is kept either way.
   */
  w.setRotowire = (o) => {
    const sig = rwSig(o)
    w.rw.news = o.news || new Map()
    w.rw.latest = o.latest || []
    w.rw.matched = o.matched || null
    w.rw.at = o.at || Date.now()
    if (sig === w.rw.sig) return false
    Object.assign(w.rw, { injuries: o.injuries, gameday: o.gameday, practice: o.practice, weather: o.weather, projections: o.projections, sig })
    w.bump()
    return true
  }

  w.injuryOf = (playerId) => {
    const p = w.players.get(String(playerId))
    const list = p ? w.allInjuries().get(p.teamId) || [] : []
    const hit = list.find((i) => i.athleteId === String(playerId))
    const practice = w.practiceOf(playerId)
    if (hit) return { status: hit.status, severity: injurySeverity(hit.status), detail: hit.detail, ...(practice ? { practice } : {}), ...(hit.inactive ? { inactive: true } : {}), ...(hit.source === 'rotowire' ? { source: 'rotowire' } : {}) }
    // active on game day: whatever his roster entry still says, he's playing
    if (w.rw.gameday.get(String(playerId))?.active) return null
    return p?.injury ? { status: p.injury, severity: injurySeverity(p.injury) } : null
  }

  // ---- persistence -------------------------------------------------------------------------
  w.snapshotCore = () => ({
    v: 2,
    season: w.season,
    seasonType: w.seasonType,
    week: w.week,
    games: [...w.games.values()].map(({ _sig, ...g }) => g),
    teams: [...w.teams.values()],
    lines: [...w.lines].map(([id, l]) => [id, { props: l.props, at: l.at }]),
    injuries: [...w.injuries],
    summaries: [...w.summaries]
      .filter(([, s]) => s.data?.status?.state !== 'in')
      .map(([id, s]) => [id, { at: s.at, data: { ...s.data, players: s.data?.status?.state === 'post' ? s.data.players : {} } }]),
    at: w.at,
    savedAt: Date.now(),
  })
  w.snapshotRosters = () => ({ players: [...w.players.values()], rosters: [...w.rosters], savedAt: Date.now() })
  w.snapshotSchedules = () => ({ schedules: [...w.schedules], savedAt: Date.now() })
  /** Logs grouped by team so the store holds ~32 documents instead of hundreds. */
  w.snapshotLogs = () => {
    const byTeam = new Map()
    for (const [pid, rows] of w.logs) {
      const tid = w.players.get(pid)?.teamId || 'none'
      if (!byTeam.has(tid)) byTeam.set(tid, {})
      byTeam.get(tid)[pid] = { rows, meta: w.logMeta.get(pid) || {} }
    }
    return byTeam
  }

  w.restore = ({ core, rosters, schedules, logs }) => {
    if (core?.v === 2) {
      w.season = core.season
      w.seasonType = core.seasonType
      w.week = core.week
      for (const g of core.games || []) w.games.set(g.id, { ...g, _sig: gameSig(g) })
      for (const t of core.teams || []) w.teams.set(t.id, t)
      for (const [id, l] of core.lines || []) w.lines.set(id, { ...l, sig: '' })
      for (const [tid, list] of core.injuries || []) w.injuries.set(tid, list)
      for (const [id, s] of core.summaries || []) w.summaries.set(id, s)
      w.at = { ...(core.at || {}) }
    }
    w.aVersion++
    if (rosters) {
      for (const p of rosters.players || []) w.players.set(p.id, p)
      for (const [tid, r] of rosters.rosters || []) w.rosters.set(tid, r)
    }
    if (schedules) for (const [tid, s] of schedules.schedules || []) w.schedules.set(tid, s)
    for (const doc of logs || []) {
      for (const [pid, x] of Object.entries(doc || {})) {
        w.logs.set(pid, x.rows || [])
        w.logMeta.set(pid, x.meta || {})
      }
    }
    w.version++
  }

  return w
}

/** A short fingerprint of what the analytics read from RotoWire (statuses, practice, forecasts, projections). */
function rwSig(o) {
  const parts = []
  for (const [k, v] of o.injuries || []) parts.push(`i${k}:${v.status}:${v.detail || ''}`)
  for (const [k, v] of o.gameday || []) parts.push(`g${k}:${v.active ? 1 : 0}`)
  for (const [k, v] of o.practice || []) parts.push(`p${k}:${v.map((d) => d.status).join(',')}`)
  for (const [k, v] of o.weather || []) parts.push(`w${k}:${v.wind}:${v.precip}:${v.dome}:${v.condition}:${v.tempLow}:${v.tempHigh}`)
  for (const [k, v] of o.projections || []) parts.push(`j${k}:${Object.entries(v).map(([m, x]) => `${m}${Math.round(x * 10)}`).join(',')}`)
  let h = 2166136261
  const str = parts.sort().join('|')
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619)
  return `${parts.length}:${(h >>> 0).toString(36)}`
}

function gameSig(g) {
  return [g.status?.state, g.status?.period, g.status?.clock, g.home?.score, g.away?.score, g.situation?.text, g.situation?.possession, g.odds?.total, g.odds?.homeSpread, g.odds?.homeMl, g.status?.short].join('|')
}
