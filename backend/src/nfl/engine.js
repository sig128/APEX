// The NFL data engine. Keeps the week's games, lines, rosters and game logs fresh and pushes
// changes to SSE subscribers.
//
// daemon mode (backend/server.js): a scheduler runs the tasks on adaptive intervals.
// lazy mode (Cloud Functions): no idle timers; requests refresh whatever is stale and the live
// loop only runs while someone is connected to the stream.
import { createEspnClient } from '../providers/espn/client.js'
import { createOddsApi, ODDS_SPORTS } from '../providers/oddsapi/props.js'
import { oddsKeys } from '../providers/oddsapi/keys.js'
import { createWarehouse, ROSTER_V } from './warehouse.js'
import { createScheduler } from '../lib/scheduler.js'
import { createPropLog } from './proplog.js'
import { createTicker } from './ticker.js'
import { createSignals } from './signals.js'
import { createNews } from './news.js'
import { createTendencies } from './tendencies/index.js'
import { buildOverlay } from '../rotowire/apply.js'
import { createStore } from '../lib/store.js'
import { createViews } from './services/views.js'
import { log, errText } from '../lib/log.js'
import { mapLimit, mean } from '../lib/util.js'
import { marketRows } from './analytics/core.js'
import { sportOf } from '../sports/index.js'

const MIN = 60_000
const HOUR = 60 * MIN

/** YYYYMMDD in US Eastern time (ESPN's day for daily slates), `days` from now. */
export function etDay(ms, days = 0) {
  const d = new Date(ms + days * 86_400_000)
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d)
  const get = (t) => parts.find((p) => p.type === t)?.value
  return `${get('year')}${get('month')}${get('day')}`
}

/** APEX_ODDS_SPORTS=nfl,nba,nhl: the leagues that get The Odds API's prices (credits per league). */
export function oddsLeagues(env = process.env) {
  const raw = String(env.APEX_ODDS_SPORTS || 'nfl').toLowerCase()
  if (raw === 'all') return Object.keys(ODDS_SPORTS)
  return raw.split(',').map((s) => s.trim()).filter((s) => ODDS_SPORTS[s])
}

/** The day of the week in US Eastern time, 0 = Sunday (when NFL practice reports come out). */
export function etWeekday(ms) {
  const d = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(new Date(ms))
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(d)
}

export function createEngine({ mode = 'daemon', http, store, hub, sport = 'nfl', oddsApiKey = oddsKeys().join(','), now = () => Date.now(), backfillBatch, tendencies: tendSource = null, rotowire = null } = {}) {
  const S = sportOf(sport)
  const NS = S.key // store namespace: 'nfl' stays where it always was
  const espn = createEspnClient({ http, sport: S.espn.sport, league: S.espn.league, fam: S.fam, headshots: S.headshots })
  const wh = createWarehouse()
  // every book's prices from The Odds API, for the leagues in APEX_ODDS_SPORTS (default the NFL;
  // each league added spends its own daily credit budget). The NBA, MLB, NHL and WNBA lines carry
  // DraftKings' prices from ESPN either way.
  const odds = oddsApiKey && ODDS_SPORTS[S.key] && oddsLeagues().includes(S.key) ? createOddsApi({ http, store, apiKey: oddsApiKey, sport: S.key, now }) : null
  let started = null
  let restored = false
  const staleLogs = new Set() // players whose current-season log needs a refetch (their game ended)
  const logFails = new Map() // player -> gamelog fetches in a row that failed (not 404s)
  let logsGot = 0 // gamelogs fetched (a 404 counts: there's nothing to fetch), to see a batch move
  const running = new Map() // task -> promise (single flight)
  // the second layer: usage and coaching tendencies from nflverse (the NFL only)
  const tend = S.key === 'nfl' && tendSource ? createTendencies({ source: tendSource, store, now }) : null
  // RotoWire (when its key is set): injury and practice reports, inactives, weather, projections, news
  const rw = rotowire ? rotowire.league(S.key) : null

  // ---- helpers -----------------------------------------------------------------------------
  const games = () => [...wh.games.values()]
  const liveGames = () => games().filter((g) => g.status.state === 'in')
  const kickoffIn = () => {
    const t = now()
    const next = games().filter((g) => g.status.state === 'pre').map((g) => Date.parse(g.date) - t).filter((x) => Number.isFinite(x))
    return next.length ? Math.min(...next) : Infinity
  }
  const season = () => wh.season || new Date(now()).getUTCFullYear() - (new Date(now()).getUTCMonth() < 2 ? 1 : 0)
  const age = (k) => now() - (wh.at[k] || 0)

  function publish(topic, event, data) {
    if (hub) hub.publish(topic, event, data)
  }

  // ---- tasks ---------------------------------------------------------------------------------
  /**
   * Week slates are one scoreboard. Day slates are ESPN's current day (which keeps last night's
   * late games until it rolls over), today in Eastern time when that isn't it yet (early in the
   * morning ESPN still shows yesterday), and tomorrow.
   */
  async function fetchScoreboard(priority) {
    if (S.calendar === 'matchweek') {
      // soccer: yesterday through the next seven days in one call (matches bunch up on weekends)
      const sb = await espn.scoreboard({ dates: `${etDay(now(), -1)}-${etDay(now(), 7)}`, limit: 200 }, { priority })
      const t = now()
      return { ...sb, games: sb.games.filter((g) => g.status.state !== 'post' || t - Date.parse(g.date) < 30 * HOUR) }
    }
    const today = await espn.scoreboard({}, { priority })
    if (S.calendar !== 'day') return today
    const todayKey = etDay(now())
    const covers = today.games.some((g) => etDay(Date.parse(g.date)) === todayKey)
    const days = covers ? [etDay(now(), 1)] : [todayKey, etDay(now(), 1)]
    const more = []
    for (const d of days) {
      try {
        more.push(await espn.scoreboard({ dates: d }, { priority: 'background' }))
      } catch (e) {
        log.warn('day scoreboard failed', { sport: S.key, day: d, err: errText(e) })
      }
    }
    const seen = new Set(today.games.map((g) => g.id))
    const games = [...today.games]
    for (const sb of more) {
      for (const g of sb?.games || []) {
        if (seen.has(g.id)) continue
        seen.add(g.id)
        games.push(g)
      }
    }
    // a finished day can drop off once the next one has games
    const t = now()
    const keep = games.filter((g) => g.status.state !== 'post' || t - Date.parse(g.date) < 30 * HOUR)
    return { ...today, games: keep }
  }

  async function scoreboardTask() {
    const sb = await fetchScoreboard(liveGames().length ? 'live' : 'normal')
    const { changed, transitions } = wh.setScoreboard(sb, now())
    for (const tr of transitions) {
      const g = wh.games.get(tr.id)
      if (tr.to === 'post' && g) {
        for (const p of wh.players.values()) if (p.teamId === g.home?.id || p.teamId === g.away?.id) staleLogs.add(p.id)
        for (const t of [g.home?.id, g.away?.id]) if (t && wh.schedules.has(t)) wh.schedules.get(t).at = 0
      }
    }
    if (changed) publish('scoreboard', 'update', views.strip())
    return changed
  }

  async function summariesTask() {
    const t = now()
    const todo = []
    for (const g of games()) {
      const s = wh.summaries.get(g.id)
      const ageMs = s ? t - s.at : Infinity
      if (g.status.state === 'in') todo.push([g, 'live'])
      else if (g.status.state === 'post' && (!s || s.data?.status?.state !== 'post')) todo.push([g, 'normal'])
      else if (g.status.state === 'pre') {
        const until = Date.parse(g.date) - t
        const maxAge = until < 3 * HOUR ? 5 * MIN : until < 36 * HOUR ? 30 * MIN : 3 * HOUR
        if (ageMs > maxAge) todo.push([g, 'background'])
      }
    }
    await mapLimit(todo, 4, async ([g, priority]) => {
      try {
        const s = await espn.summary(g.id, { priority })
        wh.setSummary(g.id, s, now())
        // live box scores, and the final one when a game ends
        if (g.status.state !== 'pre' || s.status?.state !== 'pre') {
          publish(`game:${g.id}`, 'update', views.liveGame(g.id))
        }
      } catch (e) {
        log.warn('summary failed', { game: g.id, err: errText(e) })
      }
    })
    if (liveGames().length) {
      const diff = views.trackerDiff()
      if (diff && Object.keys(diff).length) publish('tracker', 'update', diff)
    }
    wh.at.summaries = now()
  }

  // soccer: how many logs the standard lines were made from, per game (more logs, new lines)
  const modelBasis = new Map()
  async function linesTask() {
    const t = now()
    const pre = games().filter((g) => g.status.state === 'pre')
    await mapLimit(pre, 3, async (g) => {
      const cur = wh.lines.get(g.id)
      const until = Date.parse(g.date) - t
      const maxAge = until < 3 * HOUR ? 4 * MIN : 12 * MIN
      const newLogs = S.fam.MODEL_LINES && modelBasis.get(g.id) !== wh.logs.size
      if (cur && t - cur.at < maxAge && !newLogs) return
      if (S.fam.MODEL_LINES) modelBasis.set(g.id, wh.logs.size)
      let props = []
      try {
        props = await espn.propBets(g.id, { priority: 'normal' })
      } catch (e) {
        // soccer games often have no prop feed at all: the standard lines stand in
        if (!S.fam.MODEL_LINES) {
          log.warn('prop lines failed', { game: g.id, err: errText(e) })
          return
        }
      }
      if (S.fam.MODEL_LINES) props = withModelLines(g, props)
      if (wh.setLines(g.id, props, now(), { keepMissing: until < 45 * MIN })) publish(`props:${g.id}`, 'update', { gameId: g.id, at: now() })
    })
    wh.at.lines = now()
  }

  /**
   * Soccer: the standard lines for each likely starter on both teams (the line nearest his usual
   * output in the last ten appearances), the anytime goal and assist for those with any, and each
   * team's goals. Marked `model`: research lines, not posted by a book, unless a price arrives.
   * A posted line from the feed always wins over a standard one.
   */
  function withModelLines(g, posted) {
    const fam = S.fam
    const out = [...posted]
    const have = new Set(posted.map((p) => `${p.athleteId || `t${p.teamId}`}:${p.market}`))
    const yr = season()
    const near = (avg, lines) => lines.reduce((best, x) => (Math.abs(x - avg) < Math.abs(best - avg) - 1e-9 ? x : best), lines[0])
    const at = new Date(now()).toISOString()
    for (const team of [g.home, g.away]) {
      if (!team?.id) continue
      for (const p of wh.players.values()) {
        if (p.teamId !== team.id || p.active === false) continue
        const logs = wh.logs.get(p.id)
        if (!logs || logs.length < 5 || fam.roleOf(p, logs, yr) < 0.6) continue
        const group = fam.posGroup(p.pos || logs[logs.length - 1]?.pos)
        for (const market of fam.BOARD_MARKETS[group] || []) {
          if (have.has(`${p.id}:${market}`)) continue
          const rows = marketRows(logs, market).slice(-10)
          if (rows.length < 5) continue
          const avg = mean(rows.map((r) => r.v))
          const lines = fam.MODEL_LINES[market]
          if (fam.MARKETS[market]?.oneSided) {
            // an anytime goal or assist only for players who've had one lately
            if (!marketRows(logs, market).slice(-20).some((r) => r.v > 0)) continue
          } else if (avg < 0.25 && lines[0] === 0.5) continue
          const line = near(avg, lines)
          out.push({ athleteId: p.id, teamId: null, market, line, alts: lines.filter((x) => x !== line && Math.abs(x - line) <= 1), open: null, updated: at, book: null, prices: null, model: true })
        }
      }
      // the team's goals: the standard line nearest its last ten
      if (!have.has(`t${team.id}:teamPts`)) {
        const sched = (wh.schedules.get(team.id)?.games || []).filter((x) => x.completed && Number.isFinite(x.pf)).slice(-10)
        if (sched.length >= 5) {
          const line = near(mean(sched.map((x) => x.pf)), fam.MODEL_LINES.teamPts)
          out.push({ athleteId: null, teamId: team.id, market: 'teamPts', line, alts: fam.MODEL_LINES.teamPts.filter((x) => x !== line && Math.abs(x - line) <= 1), open: null, updated: at, book: null, prices: null, model: true })
        }
      }
    }
    return out
  }

  // rosters saved before they carried what the lineup card shows: load them again, once
  const gameTeams = () => new Set(games().flatMap((g) => [g.home?.id, g.away?.id]).filter(Boolean))
  const rostersOld = () => [...gameTeams()].some((tid) => wh.rosters.has(tid) && (wh.rosters.get(tid).v || 1) < ROSTER_V)

  async function rostersTask() {
    const teams = gameTeams()
    const t = now()
    // a roster saved before rosters carried bios (ROSTER_V) loads again once, so the lineup card has them
    const todo = [...teams].filter((tid) => !wh.rosters.has(tid) || t - wh.rosters.get(tid).at > 6 * HOUR || (wh.rosters.get(tid).v || 1) < ROSTER_V)
    await mapLimit(todo, 4, async (tid) => {
      try {
        wh.setRoster(tid, await espn.roster(tid, { priority: 'background' }), now())
      } catch (e) {
        log.warn('roster failed', { team: tid, err: errText(e) })
      }
    })
    if (!wh.at.teams || t - wh.at.teams > 24 * HOUR) {
      try {
        wh.setTeams(await espn.teams({ priority: 'background' }), now())
      } catch (e) {
        log.warn('teams failed', { err: errText(e) })
      }
    }
    wh.at.rosters = now()
    applyRotowire()
  }

  async function schedulesTask() {
    const teams = new Set(games().flatMap((g) => [g.home?.id, g.away?.id]).filter(Boolean))
    const t = now()
    const yr = season()
    const todo = [...teams].filter((tid) => {
      const s = wh.schedules.get(tid)
      return !s || s.season !== yr || t - s.at > 6 * HOUR
    })
    await mapLimit(todo, 4, async (tid) => {
      try {
        wh.setSchedule(tid, await espn.schedule(tid, yr, { priority: 'background' }), yr, now())
      } catch (e) {
        log.warn('schedule failed', { team: tid, err: errText(e) })
      }
    })
    wh.at.schedules = now()
  }

  /** Players whose logs we need: everyone with a line this week, plus injured starters (for "without" splits). */
  function wantedPlayers() {
    const ids = new Set()
    for (const l of wh.lines.values()) for (const p of l.props) if (p.athleteId) ids.add(p.athleteId)
    const playing = new Set(games().flatMap((g) => [g.home?.id, g.away?.id]))
    // soccer's lines come from the logs themselves: everyone on the teams playing is wanted
    if (S.fam.MODEL_LINES) for (const p of wh.players.values()) if (playing.has(p.teamId) && p.active !== false) ids.add(p.id)
    for (const [tid, list] of wh.allInjuries()) {
      if (!playing.has(tid)) continue
      for (const i of list) if (S.fam.KEY_POSITIONS.includes(i.pos)) ids.add(i.athleteId)
    }
    return [...ids]
  }

  /**
   * Game logs still to fetch, as [playerId, season], most needed first:
   * - first: what the board can't do without: this season's log, or last season's for a player
   *   with only a few games this season (early on, or back from injury)
   * - next: this season's logs to refresh (a game ended, or older than 18 hours)
   * - later: the rest of last season (more history behind the splits)
   */
  function logsPlan() {
    const yr = season()
    const t = now()
    const wanted = wantedPlayers()
    const first = []
    const next = []
    const later = []
    for (const pid of wanted) {
      const meta = wh.logMeta.get(pid) || {}
      if (!meta[yr]) first.push([pid, yr])
      else if (staleLogs.has(pid) || t - meta[yr] > 18 * HOUR) next.push([pid, yr])
      if (!meta[yr - 1]) (meta[yr] && gamesIn(pid, yr) < THIN_SEASON ? first : later).push([pid, yr - 1])
    }
    return { wanted: wanted.length, first, next, later }
  }
  const THIN_SEASON = 8
  const gamesIn = (pid, yr) => (wh.logs.get(pid) || []).reduce((n, r) => n + (r.season === yr ? 1 : 0), 0)
  function logsTodo() {
    const p = logsPlan()
    return [...p.first, ...p.next, ...p.later]
  }

  /**
   * Whether the board is ready to build parlays on: nearly every player with a line has the
   * games the screens are measured on (see logsPlan's `first`). A player ESPN keeps refusing
   * stops counting after three tries, so one bad log can't hold the builder up for good.
   */
  function readiness() {
    const p = logsPlan()
    const missing = p.first.filter(([pid]) => (logFails.get(pid) || 0) < 3).length
    const allow = Math.max(4, Math.ceil(p.wanted * 0.03))
    return { ready: missing <= allow, wanted: p.wanted, have: Math.max(0, p.wanted - missing), missing }
  }

  /**
   * A build waits on this: the logs the board can't do without, batch after batch, until it's
   * ready or the budget runs out. Stops early when a batch fetches nothing (ESPN refusing). A
   * player can take two batches (this season shows few games, so last season is wanted too).
   */
  async function warmLogs(budgetMs = 12_000) {
    if (!started) return readiness()
    try {
      await started
    } catch {
      return readiness()
    }
    const until = Date.now() + budgetMs
    let r = readiness()
    while (!r.ready && Date.now() < until) {
      const got = logsGot
      let timer
      await Promise.race([runTask('logs'), new Promise((ok) => (timer = setTimeout(ok, Math.max(0, until - Date.now()))))])
      clearTimeout(timer)
      r = readiness()
      if (logsGot === got) break
    }
    // saved for the next fresh instance (finishes while the page asks again)
    if (wh.dirty.size && mode === 'lazy' && age('persist') > 5000) {
      wh.at.persist = now()
      runTask('persist')
    }
    return r
  }

  // soccer logs come a team at a time from match lineups, so a batch can be much bigger
  async function logsTask(limit = backfillBatch ?? (S.fam.LOGS_FROM_SUMMARIES ? 160 : mode === 'lazy' ? 24 : 60)) {
    const yr = season()
    const todo = logsTodo()
    const batch = todo.slice(0, limit)
    await mapLimit(batch, 6, async ([pid, yr2]) => {
      try {
        const rows = await espn.gamelog(pid, yr2, { priority: 'background', teamId: wh.players.get(pid)?.teamId || null, current: yr2 === yr })
        wh.setLogs(pid, yr2, rows, now())
        if (yr2 === yr) staleLogs.delete(pid)
        logFails.delete(pid)
        logsGot++
      } catch (e) {
        // A 404 usually means the player has no log that season (rookie). Remember it so we don't retry forever.
        if (e.status === 404) {
          wh.setLogs(pid, yr2, [], now())
          logsGot++
        } else {
          logFails.set(pid, (logFails.get(pid) || 0) + 1)
          log.warn('gamelog failed', { player: pid, season: yr2, err: errText(e) })
        }
      }
    })
    wh.at.logs = now()
    return { done: batch.length, left: todo.length - batch.length }
  }

  async function oddsTask() {
    if (!odds) return
    const upcoming = games().filter((g) => g.status.state === 'pre' && Date.parse(g.date) - now() < 30 * HOUR)
    const prices = await odds.refresh({ games: upcoming, players: wh.players, teamAbbr: wh.teamAbbr })
    if (prices) {
      wh.prices = prices
      wh.bump('core')
    }
    wh.at.odds = now()
  }

  /**
   * Prices for a slip's games right now (the background refresh only buys games within 30
   * hours). Games that haven't started, at most four, out of the same daily budget. True when
   * new prices came in.
   */
  async function priceNow(gameIds) {
    if (!odds) return false
    const want = new Set((gameIds || []).map(String))
    const list = games().filter((g) => want.has(String(g.id)) && g.status.state === 'pre')
    if (!list.length) return false
    const prices = await odds.priceGames({ games: list, players: wh.players })
    if (!prices) return false
    wh.prices = prices
    wh.bump('core')
    return true
  }

  // ---- persistence -------------------------------------------------------------------------
  let livePersistAt = 0
  async function persist(force = false) {
    if (!store) return
    if (!force && !wh.dirty.size) return
    // score-only changes are saved at most every two minutes (a cold start re-reads the
    // scoreboard anyway); anything that moves the analytics is saved right away
    if (!force && wh.dirty.size === 1 && wh.dirty.has('live') && now() - livePersistAt < 2 * MIN) return
    const dirty = new Set(wh.dirty)
    wh.dirty.clear()
    try {
      if (force || dirty.has('core') || dirty.has('live')) {
        await store.set(NS, 'core', wh.snapshotCore())
        livePersistAt = now()
      }
      if (force || dirty.has('rosters')) await store.set(NS, 'rosters', wh.snapshotRosters())
      if (force || dirty.has('schedules')) await store.set(NS, 'schedules', wh.snapshotSchedules())
      if (force || dirty.has('logs')) {
        const byTeam = wh.snapshotLogs()
        await mapLimit([...byTeam], 4, ([tid, doc]) => store.set(NS, `logs:${tid}`, doc))
        await store.set(NS, 'logteams', [...byTeam.keys()])
      }
    } catch (e) {
      for (const d of dirty) wh.dirty.add(d)
      log.warn('persist failed', { err: errText(e) })
    }
  }

  async function restore() {
    if (!store || restored) return
    restored = true
    try {
      const [core, rosters, schedules, teams] = await Promise.all([store.get(NS, 'core'), store.get(NS, 'rosters'), store.get(NS, 'schedules'), store.get(NS, 'logteams')])
      const logs = teams ? await mapLimit(teams, 6, (tid) => store.get(NS, `logs:${tid}`)) : []
      wh.restore({ core, rosters, schedules, logs })
      if (core) log.info(`restored ${NS} snapshot`, { games: wh.games.size, players: wh.players.size, logs: wh.logs.size, ageMin: Math.round((now() - (core.savedAt || 0)) / MIN) })
    } catch (e) {
      log.warn('restore failed', { err: errText(e) })
    }
  }

  // ---- running tasks -------------------------------------------------------------------------
  const TASKS = {
    scoreboard: { run: scoreboardTask, every: () => (liveGames().length ? 15_000 : kickoffIn() < 2 * HOUR ? MIN : kickoffIn() < 24 * HOUR ? 5 * MIN : 15 * MIN) },
    summaries: { run: summariesTask, every: () => (liveGames().length ? 20_000 : 5 * MIN) },
    lines: { run: linesTask, every: () => (kickoffIn() < 3 * HOUR ? 2 * MIN : 6 * MIN) },
    rosters: { run: rostersTask, every: () => 30 * MIN },
    schedules: { run: schedulesTask, every: () => 30 * MIN },
    logs: { run: () => logsTask(), every: () => (wantedPlayers().some((p) => !wh.logMeta.get(p)) || staleLogs.size ? 15_000 : 10 * MIN) },
    odds: { run: oddsTask, every: () => 30 * MIN },
    persist: { run: () => persist(), every: () => (mode === 'lazy' ? 20_000 : 60_000), runAtStart: false },
    // what the board backed before each game, and how it came out (the admin page's record)
    proplog: { run: () => engine.proplog?.maybeTick(), every: () => 5 * MIN, runAtStart: false },
    // the movement ticker on posted picks (members watch it live; every 30 s while someone is)
    ticker: { run: () => engine.ticker?.tick(), every: () => (hub?.hasSubscribers?.('ticker') ? 30_000 : 3 * MIN), runAtStart: false },
    // usage and coaching tendencies (nflverse), rebuilt twice a day; the props read them again
    tendencies: { run: () => tendenciesTask(), every: () => (tend ? HOUR : 24 * HOUR) },
    // RotoWire's feeds, each on its own clock (the layer knows which are due)
    rotowire: { run: () => rotowireTask(), every: () => (rw ? MIN : 24 * HOUR) },
  }

  /** What RotoWire's polling needs to know about the slate. */
  function rwInfo() {
    const t = now()
    return { now: t, kickoffIn: kickoffIn(), live: liveGames().length > 0, games: games().filter((g) => g.status?.state !== 'post').length, week: S.key === 'nfl' && (wh.seasonType === 2 || wh.seasonType == null) ? wh.week : null, dow: etWeekday(t) }
  }
  async function rotowireTask() {
    if (!rw) return
    await rw.refresh(rwInfo())
    applyRotowire()
  }
  // RotoWire's data matched to our players and games again when it or the rosters change
  let rwApplied = ''
  function applyRotowire() {
    if (!rw) return false
    const sig = `${rw.version()}:${wh.players.size}:${wh.teams.size}:${wh.games.size}:${wh.week}`
    if (sig === rwApplied) return false
    rwApplied = sig
    try {
      return wh.setRotowire(buildOverlay({ league: S.key, data: rw.data(), players: wh.players.values(), teams: wh.teams.values(), games: games(), now: now() }))
    } catch (e) {
      log.warn('rotowire apply failed', { sport: S.key, err: errText(e) })
      return false
    }
  }
  async function tendenciesTask() {
    if (!tend || !tend.due(season())) return
    await tend.refresh(season())
    wh.bump()
  }

  // tasks whose last run failed, with the upstream status: shown on /status (a code, never a URL)
  const failing = new Map()
  function runTask(name) {
    if (running.has(name)) return running.get(name)
    const p = (async () => {
      try {
        await TASKS[name].run()
        failing.delete(name)
      } catch (e) {
        failing.set(name, { at: now(), status: Number(e?.status) || null })
        log.warn('task error', { task: name, err: errText(e) })
      } finally {
        running.delete(name)
      }
    })()
    running.set(name, p)
    return p
  }

  const scheduler = createScheduler({
    tasks: Object.entries(TASKS).map(([name, t]) => ({ name, run: t.run, every: t.every, runAtStart: t.runAtStart })),
  })
  let liveLoop = null

  /** Everything needed for the first page: restore the snapshot, then the scoreboard. */
  async function bootstrap() {
    // The snapshot remembers when any instance last ran the odds, so this one may not run them
    // for a while; it starts from the prices they saved instead of showing none.
    const [, saved, T] = await Promise.all([restore(), odds ? odds.cached().catch(() => null) : null, tend ? tend.restore(wh.season || season()) : null, rw ? rw.restore().catch(() => null) : null])
    if (T) wh.bump()
    applyRotowire()
    if (saved?.size && !wh.prices.size) {
      wh.prices = saved
      wh.bump()
    }
    const needScoreboard = !wh.games.size || age('scoreboard') > 2 * MIN
    if (needScoreboard) await runTask('scoreboard')
    if (mode === 'daemon') {
      scheduler.start()
      return
    }
    // lazy: make sure lines/rosters exist before the first board renders (bounded wait)
    const first = []
    if (!wh.lines.size || age('lines') > 10 * MIN) first.push(runTask('lines'))
    if (!wh.rosters.size || age('rosters') > 6 * HOUR || rostersOld()) first.push(runTask('rosters'))
    await Promise.race([Promise.all(first), new Promise((r) => setTimeout(r, 6000))])
    touch()
  }

  /** Lazy mode: kick off whatever is stale, without waiting. */
  function touch() {
    if (mode !== 'lazy' || !started) return
    const live = liveGames().length > 0
    const due = {
      scoreboard: age('scoreboard') > (live ? 15_000 : 2 * MIN),
      summaries: age('summaries') > (live ? 20_000 : 10 * MIN),
      lines: age('lines') > 6 * MIN,
      // an old roster that failed to load waits a couple of minutes before the next try
      rosters: age('rosters') > 6 * HOUR || (rostersOld() && age('rosters') > 2 * MIN),
      schedules: age('schedules') > 6 * HOUR,
      logs: age('logs') > 20_000 && (staleLogs.size > 0 || wantedPlayers().some((p) => !wh.logMeta.get(p)) || age('logs') > 3 * HOUR),
      odds: Boolean(odds) && age('odds') > 30 * MIN,
      tendencies: Boolean(tend?.due(season())),
      rotowire: Boolean(rw?.due(rwInfo())),
      persist: wh.dirty.size > 0 && age('persist') > 15_000,
      ticker: Boolean(engine.ticker?.due()),
    }
    for (const [name, isDue] of Object.entries(due)) {
      if (!isDue) continue
      if (name === 'persist') wh.at.persist = now()
      runTask(name)
    }
    applyRotowire()
  }

  /**
   * Serverless (Vercel): the instance is frozen as soon as a response is sent, so work kicked off
   * by touch() would never finish there. The host keeps the instance alive for this promise
   * after the response: everything stale gets done, game logs batch after batch, within the
   * time budget. Without it a fresh instance's board stays empty while its logs wait.
   */
  async function catchUp(budgetMs = 45_000) {
    if (mode !== 'lazy' || !started) return { skipped: true }
    const until = Date.now() + budgetMs
    // the tendencies (a big download, twice a day) finish in their own time, not a page's
    const settle = () => Promise.race([Promise.allSettled([...running].filter(([k]) => k !== 'tendencies').map(([, p]) => p)), new Promise((r) => setTimeout(r, Math.max(0, until - Date.now())))])
    try {
      await started
    } catch {
      return { skipped: true }
    }
    touch()
    await settle()
    let rounds = 0
    let left = logsTodo().length
    while (left > 0 && Date.now() < until && rounds < 20) {
      await runTask('logs')
      const next = logsTodo().length
      if (next >= left) break // ESPN refused what's left; the next request tries again
      left = next
      rounds++
    }
    if (wh.dirty.size) {
      wh.at.persist = now()
      await Promise.race([runTask('persist'), settle()])
    }
    if (engine.proplog && left === 0) {
      let timer
      await Promise.race([engine.proplog.maybeTick(), new Promise((r) => (timer = setTimeout(r, Math.max(0, until - Date.now()))))])
      clearTimeout(timer)
    }
    const out = { rounds, left, logs: wh.logs.size, ms: Date.now() - (until - budgetMs) }
    if (rounds || left) log.info('caught up', { sport: S.key, ...out })
    return out
  }

  /** Lazy mode: while anyone holds a stream open, keep live data moving. */
  function onSubscribersChanged(count) {
    if (mode !== 'lazy') return
    if (count > 0 && !liveLoop) {
      liveLoop = setInterval(() => touch(), 5000)
    } else if (count === 0 && liveLoop) {
      clearInterval(liveLoop)
      liveLoop = null
    }
  }

  /**
   * The slate the lock and its ledger belong to: the week, or for daily sports the day of the next
   * game still to finish (at 11 PM, once tonight's games are final, that's tomorrow).
   */
  const slate = () => {
    if (S.calendar === 'week') return wh.week
    const t = now()
    const next = [...wh.games.values()]
      .filter((g) => g.status?.state !== 'post')
      .map((g) => Date.parse(g.date))
      .filter((ms) => Number.isFinite(ms) && ms > t - 12 * 3_600_000)
      .sort((a, b) => a - b)[0]
    const d = etDay(next ?? t)
    return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`
  }

  const engine = {
    sport: S,
    slate,
    mode,
    wh,
    espn,
    store,
    hub,
    now,
    season,
    ensureStarted() {
      if (!started) {
        started = bootstrap().catch((e) => {
          log.error('engine bootstrap failed', { err: errText(e) })
          started = null
          throw e
        })
      } else touch()
      return started
    },
    touch,
    catchUp,
    started: () => Boolean(started),
    logsLeft: () => logsTodo().length,
    readiness,
    warmLogs,
    // the usage and coaching layer (nflverse), or null
    tendencies: () => tend?.get() || null,
    runTask,
    logsTask,
    priceNow,
    persist,
    onSubscribersChanged,
    stop() {
      scheduler.stop()
      if (liveLoop) clearInterval(liveLoop)
      liveLoop = null
    },
    status() {
      return {
        sport: S.key,
        mode,
        season: wh.season,
        week: wh.week,
        games: wh.games.size,
        live: liveGames().length,
        props: [...wh.lines.values()].reduce((s, l) => s + l.props.length, 0),
        players: wh.players.size,
        logs: wh.logs.size,
        wanted: wantedPlayers().length,
        at: wh.at,
        failing: failing.size ? Object.fromEntries(failing) : undefined,
        tasks: mode === 'daemon' ? scheduler.status() : undefined,
        http: http.stats?.(),
        hub: hub?.stats?.(),
        odds: odds ? odds.status() : { enabled: false },
        tendencies: tend ? tend.status() : undefined,
        rotowire: rw ? { ...rw.status(), matched: wh.rw.matched || null } : undefined,
        version: wh.version,
      }
    },
  }
  const views = createViews(engine)
  engine.views = views
  engine.proplog = createPropLog({ engine, store, now })
  engine.ticker = createTicker({ engine, store: store || createStore({ driver: 'memory' }), now })
  engine.signals = createSignals({ engine, store: store || createStore({ driver: 'memory' }), now })
  engine.news = createNews({ engine, store: store || createStore({ driver: 'memory' }), now })
  return engine
}
