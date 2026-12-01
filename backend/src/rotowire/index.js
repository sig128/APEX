// RotoWire (api.rotowire.com): injury reports, practice reports, inactives, weather, projections
// and player news, polled the way RotoWire asks (rotowire.readme.io/docs/polling-best-practices)
// and shared between server instances through the store, so each feed is fetched about once per
// interval however many instances are running.
//
// The key: pasted on the admin page (kept in the store, which only the server reads) or the
// ROTOWIRE_API_KEY environment variable. It goes in the query string, as RotoWire's API wants,
// so a URL is never logged or shown: errors carry the feed and the HTTP status only. Without a
// key, or when a feed isn't in the plan, everything RotoWire adds is simply absent.
import crypto from 'node:crypto'
import { parseInjuries, parsePractice, parseInactives, parseWeather, parseNews, parseProjections, field, listOf } from './parse.js'
import { log } from '../lib/log.js'
import { mapLimit } from '../lib/util.js'

export const BASE = 'https://api.rotowire.com'
const NS = 'rotowire'
const MIN = 60_000
const HOUR = 60 * MIN

/** The leagues the board runs that RotoWire covers, as RotoWire names them in its paths. */
export const LEAGUES = {
  nfl: { sport: 'Football', league: 'NFL', feeds: ['injuries', 'practice', 'inactives', 'weather', 'projections', 'news'] },
  nba: { sport: 'Basketball', league: 'NBA', feeds: ['injuries', 'news'] },
  nhl: { sport: 'Hockey', league: 'NHL', feeds: ['injuries', 'news'] },
  mlb: { sport: 'Baseball', league: 'MLB', feeds: ['injuries', 'news'] },
  wnba: { sport: 'Basketball', league: 'WNBA', feeds: ['injuries', 'news'] },
}

const lower = (L) => L.league.toLowerCase()
/**
 * Each feed: its paths (the documented one first, then the older style RotoWire's quick start
 * shows), its query, how to read it, how to count it, and how often to ask.
 * info: { kickoffIn (ms), live, games, week, dow (0 = Sunday, US Eastern) }.
 */
export const FEEDS = {
  injuries: {
    label: 'Injury report',
    paths: (L) => [`/${L.sport}/${L.league}/Injuries.php`, `/${L.sport}/get-${lower(L)}-injuries.php`],
    read: (json) => ({ list: parseInjuries(json) }),
    count: (d) => d.list.length,
    every: (i) => (i.live || i.kickoffIn < 8 * HOUR ? 5 * MIN : i.kickoffIn < 48 * HOUR ? 15 * MIN : HOUR),
  },
  practice: {
    label: 'Practice report',
    paths: (L) => [`/${L.sport}/${L.league}/PracticeReport.php`, `/${L.sport}/get-${lower(L)}-practice-report.php`],
    read: (json) => parsePractice(json),
    count: (d) => Object.values(d.days || {}).reduce((n, list) => n + list.length, 0),
    // the reports come out Wednesday through Saturday
    every: (i) => (i.dow >= 3 && i.dow <= 6 ? 30 * MIN : 6 * HOUR),
  },
  inactives: {
    label: 'Game-day inactives',
    paths: (L) => [`/${L.sport}/${L.league}/Inactives.php`, `/${L.sport}/get-${lower(L)}-inactives.php`],
    read: (json) => parseInactives(json),
    count: (d) => d.games.reduce((n, g) => n + g.teams.reduce((m, t) => m + t.players.length, 0), 0),
    // announced about 90 minutes before each kickoff
    every: (i) => (i.live || i.kickoffIn < 150 * MIN ? 3 * MIN : 3 * HOUR),
  },
  weather: {
    label: 'Weather',
    paths: (L) => [`/${L.sport}/${L.league}/Weather.php`, `/${L.sport}/get-${lower(L)}-weather.php`],
    query: (i) => (i.week ? { week: i.week } : {}),
    read: (json) => parseWeather(json),
    count: (d) => d.games.filter((g) => g.weather).length,
    every: (i) => (i.kickoffIn < 30 * HOUR ? 30 * MIN : 3 * HOUR),
  },
  projections: {
    label: 'Weekly projections',
    paths: (L) => [`/${L.sport}/${L.league}/WeeklyProjections.php`, `/${L.sport}/get-${lower(L)}-weekly-projections.php`],
    query: (i) => (i.week ? { week: i.week } : {}),
    read: (json) => parseProjections(json),
    count: (d) => d.players.length,
    every: (i) => (i.kickoffIn < 30 * HOUR ? 2 * HOUR : 6 * HOUR),
  },
  news: {
    label: 'Player news',
    paths: (L) => [`/${L.sport}/${L.league}/News/Updates.php`, `/${L.sport}/get-${lower(L)}-news-updates.php`],
    query: (i, prev) => ({ hours: prev?.at ? Math.min(48, Math.max(1, Math.ceil((i.now - prev.at) / HOUR) + 1)) : 48 }),
    read: (json) => ({ list: parseNews(json) }),
    count: (d) => d.list.length,
    every: (i) => (i.live || i.kickoffIn < 8 * HOUR ? 5 * MIN : i.kickoffIn < 48 * HOUR ? 10 * MIN : 30 * MIN),
  },
}

const KEEP_NEWS_MS = 7 * 24 * HOUR
const KEEP_NEWS = 250

/** What a new fetch adds to what was kept: news piles up (newest first), practice days add up. */
function combine(feed, prev, next, t) {
  if (feed === 'news') {
    const seen = new Set()
    const all = [...(next.list || []), ...(prev?.list || [])].filter((u) => {
      if (seen.has(u.id)) return false
      seen.add(u.id)
      const at = Date.parse(u.at)
      return !Number.isFinite(at) || t - at < KEEP_NEWS_MS
    })
    all.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))
    return { list: all.slice(0, KEEP_NEWS) }
  }
  if (feed === 'practice') {
    const days = { ...(prev?.week === next.week || !next.week ? prev?.days || {} : {}) }
    if (next.date) days[next.date] = next.players
    // a week's worth: drop days older than eight days
    for (const d of Object.keys(days)) if (t - Date.parse(`${d}T12:00:00Z`) > 8 * 24 * HOUR) delete days[d]
    return { week: next.week ?? prev?.week ?? null, season: next.season ?? prev?.season ?? null, days }
  }
  return next
}

/** The reply's outline (field names only, never values): shown when a feed reads as empty, to see why. */
function shapeOf(json) {
  if (!json || typeof json !== 'object') return { top: [], sample: [] }
  const first = listOf(json, 'Players', 'Updates', 'Games', 'Injuries', 'Teams', 'News', 'Projections')[0]
  return { top: Array.isArray(json) ? ['(list)'] : Object.keys(json).slice(0, 12), sample: first && typeof first === 'object' ? Object.keys(first).slice(0, 24) : [] }
}

const keyIdOf = (k) => (k ? crypto.createHash('sha256').update(k).digest('hex').slice(0, 12) : null)
const KEY_RE = /^[A-Za-z0-9_\-.~]{8,200}$/

/** An error that never carries the URL (it has the key in it). */
function feedError(e, path) {
  const status = Number(e?.status) || 0
  const code = status === 401 || status === 403 ? 'denied' : status === 404 ? 'not_found' : status === 429 ? 'busy' : e?.code === 'timeout' ? 'timeout' : e?.code === 'bad_json' ? 'bad_reply' : status >= 500 ? 'upstream' : e?.code === 'refused' ? 'refused' : 'network'
  return Object.assign(new Error(`RotoWire ${path}: ${code}${status ? ` (HTTP ${status})` : ''}`), { status, code, path })
}

/**
 * http: the app's client (getJson). store: shared between instances. envKey: the environment's
 * key. Returns { league(key), key info and admin actions, check() }.
 */
export function createRotowire({ http, store = null, now = () => Date.now(), envKey = () => process.env.ROTOWIRE_API_KEY, base = BASE } = {}) {
  const me = crypto.randomBytes(6).toString('hex')
  let keyMemo = { at: -Infinity, key: null, from: null, setAt: null, by: null }
  const working = new Map() // `${league}:${feed}` -> the path that answered
  const layers = new Map()

  // ---- the key ---------------------------------------------------------------------------------
  async function loadKey(force = false) {
    if (!force && now() - keyMemo.at < MIN) return keyMemo
    let saved = null
    try {
      saved = store ? await store.get(NS, 'key') : null
    } catch (e) {
      log.warn('rotowire key read failed', { err: String(e?.message || e).slice(0, 120) })
      if (keyMemo.key) return keyMemo
    }
    let env = null
    try {
      env = String(envKey?.() || '').trim() || null
    } catch {
      env = null
    }
    const key = saved?.key || env
    keyMemo = { at: now(), key, from: saved?.key ? 'admin' : env ? 'env' : null, setAt: saved?.setAt || null, by: saved?.by || null, id: keyIdOf(key) }
    return keyMemo
  }
  /** For the admin page: never the key, only where it came from and its last four characters. */
  async function keyInfo() {
    const k = await loadKey()
    return { on: Boolean(k.key), from: k.from, tail: k.key ? k.key.slice(-4) : null, setAt: k.setAt, by: k.by }
  }
  async function setKey(raw, by = 'admin') {
    const key = String(raw || '').trim()
    if (!KEY_RE.test(key)) throw Object.assign(new Error('That doesn’t look like a RotoWire key. Paste it exactly as RotoWire sent it.'), { status: 400, code: 'bad_key' })
    if (!store) throw Object.assign(new Error('This server has nowhere to keep the key. Set ROTOWIRE_API_KEY instead.'), { status: 503, code: 'no_store' })
    await store.set(NS, 'key', { key, setAt: now(), by })
    await loadKey(true)
    for (const l of layers.values()) l.retryNow()
    return keyInfo()
  }
  async function removeKey() {
    if (store) await store.del(NS, 'key')
    await loadKey(true)
    return keyInfo()
  }

  // ---- one request -----------------------------------------------------------------------------
  async function call(leagueKey, feed, query = {}) {
    const k = await loadKey()
    if (!k.key) throw Object.assign(new Error('No RotoWire key'), { code: 'no_key', status: 0 })
    const L = LEAGUES[leagueKey]
    const F = FEEDS[feed]
    const all = F.paths(L)
    const known = working.get(`${leagueKey}:${feed}`)
    const paths = known ? [known, ...all.filter((p) => p !== known)] : all
    let last = null
    for (const path of paths) {
      const qs = new URLSearchParams({ format: 'json', ...Object.fromEntries(Object.entries(query).map(([a, b]) => [a, String(b)])), key: k.key })
      const t0 = Date.now()
      try {
        const json = await http.getJson(`${base}${path}?${qs}`, { priority: 'background', timeoutMs: 10_000, retries: 1 })
        // a refusal some APIs send with a 200: { "Error": "Invalid key" } and nothing else
        const said = field(json, 'Error', 'error', 'Message', 'message')
        if (typeof said === 'string' && json && typeof json === 'object' && Object.keys(json).length <= 2) throw Object.assign(new Error('refused'), { code: 'refused', said: said.replace(k.key, '…').slice(0, 160) })
        working.set(`${leagueKey}:${feed}`, path)
        return { json, path, ms: Date.now() - t0 }
      } catch (e) {
        last = Object.assign(feedError(e, path), { said: e?.said || null })
        // a path that doesn't exist: try the other style
        if (last.status === 404 && path !== paths.at(-1)) continue
        throw last
      }
    }
    throw last
  }

  // ---- a league's feeds --------------------------------------------------------------------------
  function league(leagueKey) {
    const L = LEAGUES[leagueKey]
    if (!L) return null
    if (layers.has(leagueKey)) return layers.get(leagueKey)
    // feed -> { at (last success), tried, fails, status, code, n, data, path, keyId }
    const feeds = Object.fromEntries(L.feeds.map((f) => [f, { at: 0, tried: 0, fails: 0, status: 'off', code: null, n: 0, data: null, path: null, keyId: null }]))
    let version = 0
    let restored = false
    let keyless = true

    const docKey = (f) => `${leagueKey}:${f}`
    const wait = (f, info) => {
      const s = feeds[f]
      if (s.status === 'denied' || s.status === 'refused') return 6 * HOUR
      if (s.fails) return Math.min(HOUR, 5 * MIN * 2 ** (s.fails - 1))
      // nothing on the slate: twice a day is plenty
      if (!info.games) return 12 * HOUR
      return FEEDS[f].every(info)
    }
    const isDue = (f, info) => now() - Math.max(feeds[f].tried, feeds[f].at) >= wait(f, info)

    /** Take what another instance (or the admin check) saved, when it's newer than ours. */
    function adopt(f, doc) {
      if (!doc || typeof doc !== 'object' || !feeds[f]) return false
      const s = feeds[f]
      let changed = false
      if ((doc.at || 0) > s.at && doc.data != null) {
        Object.assign(s, { at: doc.at, data: doc.data, n: doc.n || 0, path: doc.path || s.path, shape: doc.shape || null })
        version++
        changed = true
      }
      if ((doc.tried || 0) > s.tried) Object.assign(s, { tried: doc.tried, status: doc.status || s.status, code: doc.code || null, keyId: doc.keyId || s.keyId })
      return changed
    }

    /** The last fetch every instance saved: a fresh instance starts from it. */
    async function restore() {
      if (restored || !store) return
      restored = true
      await Promise.all(
        L.feeds.map(async (f) => {
          try {
            adopt(f, await store.get(NS, docKey(f)))
          } catch {
            /* the next refresh fetches it */
          }
        }),
      )
    }

    /** Fetch one feed (unless another instance just did), and save what came back. True when new data came in. */
    async function fetchFeed(f, info, k) {
      const s = feeds[f]
      // another instance may have fetched it already
      if (store) {
        let saved = null
        try {
          saved = await store.get(NS, docKey(f))
        } catch {
          saved = null
        }
        const got = adopt(f, saved)
        if (saved && saved.keyId === k.id && !isDue(f, info)) return got
        // one instance at a time: a lease on the feed for 45 seconds
        try {
          const lease = await store.update(NS, `${docKey(f)}:lease`, (l) => (l && l.until > now() && l.by !== me ? undefined : { until: now() + 45_000, by: me }))
          if (lease?.by !== me) return got
        } catch {
          /* no lease: fetch anyway, a duplicate costs one request */
        }
      }
      s.tried = now()
      s.keyId = k.id
      try {
        const res = await call(leagueKey, f, FEEDS[f].query ? FEEDS[f].query({ ...info, now: now() }, s) : {})
        const data = combine(f, s.data, FEEDS[f].read(res.json), now())
        if (f === 'weather') data.at = now()
        const doc = { at: now(), tried: now(), status: 'ok', code: null, n: FEEDS[f].count(data), data, path: res.path, keyId: k.id, shape: shapeOf(res.json) }
        Object.assign(s, doc, { fails: 0 })
        version++
        if (store) await store.set(NS, docKey(f), doc).catch((e) => log.warn('rotowire save failed', { feed: docKey(f), err: String(e?.message || e).slice(0, 120) }))
        return true
      } catch (e) {
        const code = e?.code || 'network'
        s.fails = code === 'denied' || code === 'refused' ? 0 : s.fails + 1
        s.status = code === 'denied' || code === 'refused' ? code : code === 'no_key' ? 'off' : 'error'
        s.code = code
        if (code !== 'no_key') log.warn('rotowire feed failed', { feed: docKey(f), code, status: e?.status || null })
        // so other instances don't hammer a feed the plan doesn't include
        if (store && (code === 'denied' || code === 'refused')) await store.set(NS, docKey(f), { at: s.at, tried: s.tried, status: s.status, code, n: s.n, data: s.data, path: s.path, keyId: k.id }).catch(() => {})
        return false
      }
    }

    const layer = {
      key: leagueKey,
      feeds: L.feeds,
      restore,
      version: () => version,
      /** Whether any feed is due (cheap: no store reads). */
      due(info) {
        // no key: look again every few minutes (it can be pasted on the admin page any time)
        if (keyless && now() - keyMemo.at < 5 * MIN) return false
        return L.feeds.some((f) => isDue(f, info))
      },
      /** Fetch the feeds that are due. Returns the names of those with new data. */
      async refresh(info) {
        await restore()
        const k = await loadKey()
        keyless = !k.key
        if (!k.key) {
          for (const s of Object.values(feeds)) if (s.status !== 'off') Object.assign(s, { status: 'off', code: 'no_key' })
          return []
        }
        const changed = []
        // one after another: a handful of small requests, polite to RotoWire
        for (const f of L.feeds) {
          if (!isDue(f, info) && feeds[f].keyId === k.id) continue
          if (await fetchFeed(f, info, k)) changed.push(f)
        }
        return changed
      },
      /** The latest data of every feed: { injuries, practice, ... } (null where none yet). */
      data() {
        return Object.fromEntries(L.feeds.map((f) => [f, feeds[f].data]))
      },
      retryNow() {
        for (const s of Object.values(feeds)) Object.assign(s, { tried: 0, fails: 0 })
        keyless = false
      },
      adopt,
      /** For /status: each feed's state, never the key. */
      status() {
        return { on: !keyless, feeds: Object.fromEntries(L.feeds.map((f) => [f, { status: feeds[f].status, at: feeds[f].at || null, n: feeds[f].n, code: feeds[f].code, ...(feeds[f].status === 'ok' && !feeds[f].n && feeds[f].shape ? { shape: feeds[f].shape } : {}) }])) }
      },
    }
    layers.set(leagueKey, layer)
    return layer
  }

  /**
   * The admin page's check: every feed of every league, asked once now. Reports what each one
   * returned (rows, the fields RotoWire sent, the time), never the key or the URL. What came back
   * is saved like any refresh, so the board has it right away.
   */
  async function check() {
    const k = await loadKey(true)
    if (!k.key) return { key: await keyInfo(), feeds: [] }
    const jobs = Object.entries(LEAGUES).flatMap(([lk, L]) => L.feeds.map((f) => [lk, f]))
    const feeds = await mapLimit(jobs, 4, async ([lk, f]) => {
      const F = FEEDS[f]
      const t0 = Date.now()
      const layer = league(lk)
      const docKey = `${lk}:${f}`
      let prev = null
      try {
        prev = store ? await store.get(NS, docKey) : null
      } catch {
        prev = null
      }
      try {
        const res = await call(lk, f, F.query ? F.query({ now: now(), week: null }, null) : {})
        const read = F.read(res.json)
        const data = combine(f, prev?.data || null, read, now())
        if (f === 'weather') data.at = now()
        const n = F.count(data)
        const shape = shapeOf(res.json)
        const doc = { at: now(), tried: now(), status: 'ok', code: null, n, data, path: res.path, keyId: k.id, shape }
        if (store) await store.set(NS, docKey, doc).catch(() => {})
        layer?.adopt(f, doc)
        return { league: lk, feed: f, label: F.label, ok: true, rows: f === 'practice' ? (read.players || []).length : n, ms: res.ms, path: res.path, top: shape.top, sample: shape.sample, fields: read.fields || null }
      } catch (e) {
        const code = e?.code || 'network'
        if (store && (code === 'denied' || code === 'refused')) {
          const doc = { at: prev?.at || 0, tried: now(), status: code, code, n: prev?.n || 0, data: prev?.data ?? null, path: prev?.path || null, keyId: k.id }
          await store.set(NS, docKey, doc).catch(() => {})
          layer?.adopt(f, doc)
        }
        return { league: lk, feed: f, label: F.label, ok: false, code, status: e?.status || null, said: e?.said || null, ms: Date.now() - t0, path: e?.path || null }
      }
    })
    return { key: await keyInfo(), at: now(), feeds }
  }

  return { league, keyInfo, setKey, removeKey, check, loadKey, leagues: Object.keys(LEAGUES) }
}
