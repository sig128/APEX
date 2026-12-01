// /api/<sport>/* — the stats API (free), the live stream, the AI tools (Pro). One router per
// sport engine; NFL was first, so the file keeps its name.
import { createRouter, ApiError, RAW, clientIp } from '../lib/router.js'
import { ROUTE_TIER, TOPIC_RE, PAID_TOPICS, topicAllowed } from './gate.js'
import { streamPropInsight, readKey, createReadCache } from './ai.js'
import { createIntel } from './intel.js'
import { createLedger } from './ledger.js'
import { shop, linesIndex } from './shop.js'
import { extractLegs, matchLegs, streamParlayCheck, cleanImage, MAX_TEXT } from './parlay.js'
import { atLeast } from '../billing/service.js'
import { billingConfig } from '../billing/config.js'
import { createLimiter } from '../security/rateLimit.js'
import { signTicket, verifyTicket } from '../security/ticket.js'
import { defaultAuthInstance, authMode } from '../security/auth.js'
import { parsePropId } from './analytics/core.js'
import { simulateSlip } from './analytics/sim.js'
import { readRequest, profilesView, LEG_RANGE, TARGET_RANGE } from './analytics/builder.js'
import { envInt } from '../lib/util.js'
import { NO_AI } from '../ai/llm.js'
import { createLineups } from '../lineups/service.js'

/** Optional: make every read require sign-in (APEX_READS_NEED_AUTH=1). Off by default: stats are free. */
const readsNeedAuth = () => process.env.APEX_READS_NEED_AUTH === '1'

export function createNflRouter(engine, { ai = NO_AI, auth = defaultAuthInstance, access, billing, engines = null, credits = null } = {}) {
  const r = createRouter()
  const views = engine.views
  const home = engine.sport?.key || 'nfl'
  const lineups = createLineups({ engine })
  // another league's engine, by its key ("nba"); nothing for junk like "__proto__"
  const engineFor = (key) => (key === home ? engine : engines && Object.hasOwn(engines, key) && engines[key]?.views ? engines[key] : null)

  /**
   * A slip can mix leagues. A leg is "<id>" (this league) or "<league>:<id>"; the row comes from
   * that league's board. Games, teams and players are told apart by league, so legs from two
   * leagues never share a factor in the simulation.
   */
  function legRows(refs) {
    const rows = []
    const missing = []
    const leagues = new Set()
    for (const ref of refs) {
      const s = String(ref)
      const i = s.indexOf(':')
      const key = i > 0 ? s.slice(0, i) : home
      const id = i > 0 ? s.slice(i + 1) : s
      const eng = engineFor(key)
      const row = eng && parsePropId(id) ? eng.views.findProp(id) : null
      if (!row) {
        missing.push(s)
        continue
      }
      leagues.add(key)
      rows.push({ row, key })
    }
    const mixed = leagues.size > 1
    const tag = (key, v) => (v == null || !mixed ? v : `${key}:${v}`)
    return {
      missing,
      mixed,
      rows: rows.map(({ row, key }) => (mixed ? { ...row, gameId: tag(key, row.gameId), teamId: tag(key, row.teamId), oppId: tag(key, row.oppId), playerId: tag(key, row.playerId) } : row)),
      raw: rows.map((x) => x.row),
    }
  }
  const limiter = createLimiter({ burst: envInt('APEX_RATE_BURST', 600, { min: 10 }), perSec: envInt('APEX_RATE_RPS', 20, { min: 1 }) })
  const insightLimiter = createLimiter({ burst: 6, perSec: 1 / 5 })
  const checkLimiter = createLimiter({ burst: 3, perSec: 1 / 10 })
  const intelLimiter = createLimiter({ burst: 3, perSec: 1 / 20 })
  const paywallOn = () => Boolean(access && billing && billingConfig().paywall)
  const OPEN = { ok: true, user: null, ent: { plan: 'elite', status: 'open' }, tier: 'elite' }

  async function accessFor(req) {
    if (paywallOn()) return access.resolve(req)
    if (readsNeedAuth()) {
      const user = await auth.authenticate(req)
      return { ok: true, user, ent: OPEN.ent, tier: 'elite' }
    }
    return OPEN
  }

  /**
   * Members-only features (the movement ticker, the parlay simulator): the admin and members
   * holding a real Pro or Elite pass (paid, given by the admin, or from a plan code), whether
   * passes are on sale or not, like the model reads. Open only in local dev without Firebase.
   */
  async function memberOf(req) {
    const user = await auth.identify(req).catch(() => null)
    if (authMode() === 'optional' && !paywallOn()) return { paid: true, user, ent: null }
    if (!user) return { paid: false, user: null, ent: null }
    if (billing?.aiAccess) {
      const g = await billing.aiAccess(user)
      return { paid: g.allowed, user, ent: g.ent }
    }
    return { paid: Boolean(user.admin), user, ent: null }
  }
  function needMember(m, what) {
    if (!m.user) throw new ApiError(401, 'signin', `Sign in to use ${what}.`, { need: 'pro' })
    throw new ApiError(402, 'upgrade', `${what[0].toUpperCase()}${what.slice(1)} is for members with a Pro or Elite pass.`, { need: 'pro', plan: m.ent?.plan || 'free', status: m.ent?.status || null })
  }

  function needPlan(need, a) {
    if (!a.user) throw new ApiError(401, 'signin', 'Sign in to use this.', { need })
    throw new ApiError(402, 'upgrade', need === 'pro' ? 'This is part of Pro and Elite.' : 'This is part of Elite.', { need, plan: a.tier, status: a.ent?.status })
  }

  r.use(async (ctx) => {
    const ip = clientIp(ctx.req)
    const t = limiter.take(ip)
    if (!t.ok) throw new ApiError(429, 'rate', 'Too many requests. Slow down a moment.', { retryAfter: t.retryAfter })
    const need = ctx.route.opts.tier || 'free'
    const mustAuth = readsNeedAuth()
    if (!ctx.route.opts.selfAuth && (mustAuth || (need !== 'free' && paywallOn()))) {
      const a = await accessFor(ctx.req)
      if (mustAuth && !a.user) needPlan(need, a)
      if (!atLeast(a.tier, need)) needPlan(need, a)
      ctx.access = a
      ctx.user = a.user
      if (ctx.route.opts.cache) ctx.cache = { ...ctx.route.opts.cache, priv: true }
    }
    await engine.ensureStarted()
  })

  const t = (name) => ROUTE_TIER[name] || 'free'
  const C = (maxAge, sMaxAge = maxAge, swr = maxAge * 3) => ({ maxAge, sMaxAge, swr })

  r.get('/status', { tier: t('status'), cache: C(5) }, () => {
    const s = engine.status()
    const u = s.tendencies
    const rw = s.rotowire
    return { season: s.season, week: s.week, games: s.games, live: s.live, props: s.props, players: s.players, logs: s.logs, wanted: s.wanted, at: s.at, failing: s.failing, mode: s.mode, version: s.version, odds: s.odds?.enabled || false, usage: u ? { on: u.on, through: u.through, at: u.at, players: u.players, failing: Boolean(u.failed) } : undefined, rotowire: rw ? { on: rw.on, feeds: Object.fromEntries(Object.entries(rw.feeds || {}).map(([k, f]) => [k, { status: f.status, at: f.at, n: f.n, ...(rw.matched?.[k] ? { matched: rw.matched[k].matched, missed: rw.matched[k].missed } : {}), ...(f.shape ? { shape: f.shape } : {}) }])) } : undefined }
  })
  r.get('/week', { tier: t('week'), cache: C(5, 5, 20) }, () => views.strip())
  // A fresh serverless instance has no game logs yet, so its board is empty. The request then
  // spends a few seconds loading them (every poll from a waiting page moves it along), and an
  // empty board is never cached, so nobody keeps getting it once the data is in.
  const WARM_MS = envInt('APEX_WARM_MS', 8000, { min: 0, max: 60_000 })
  /** Load before answering: the whole budget when the board is empty, a little while older seasons' logs are still coming. */
  async function warmed(ctx, build, empty) {
    let out = build()
    const left = engine.logsLeft?.() || 0
    if (WARM_MS && engine.catchUp && left > 0) {
      await engine.catchUp(empty(out) ? WARM_MS : Math.min(WARM_MS, 2000))
      out = build()
    }
    const loading = (engine.logsLeft?.() || 0) > 0
    // a board still filling in is never cached: the next request gets the rest
    if (loading || empty(out)) ctx.cache = null
    return { ...out, loading }
  }
  r.get('/home', { tier: t('home'), cache: C(15, 20, 60) }, (ctx) => warmed(ctx, () => views.home(), (o) => !o.counts.props && o.counts.pending > 0))
  r.get('/board', { tier: t('board'), cache: C(15, 20, 60) }, (ctx) => warmed(ctx, () => views.props(ctx.query), (o) => !o.total && o.pending > 0))
  // the best props, each with the detail the home page's No. 1 gets and the usage layer's read:
  // members only, like the parlay builder (a real pass, whether passes are on sale or not)
  r.get('/best', { tier: t('best'), cache: C(15, 20, 60) }, async (ctx) => {
    const m = await memberOf(ctx.req)
    if (!m.paid) needMember(m, 'the best props list')
    const out = await warmed(ctx, () => views.best(ctx.query), (o) => !o.total)
    // one member's answer is every member's, but never a shared cache's
    if (ctx.cache) ctx.cache = { ...ctx.cache, priv: true }
    return out
  })
  r.get('/props/:id', { tier: t('props'), cache: C(15, 20, 60) }, (ctx) => {
    if (!parsePropId(ctx.params.id)) throw new ApiError(400, 'bad_prop', 'That prop id is not valid.')
    const out = views.prop(ctx.params.id)
    if (!out) throw new ApiError(404, 'not_found', 'That prop is not on the board right now.')
    return out
  })
  // the usage layer's read on one prop (members): the prop page asks for it beside the read
  r.get('/props/:id/usage', { tier: t('best'), cache: C(60, 60, 240) }, async (ctx) => {
    const m = await memberOf(ctx.req)
    if (!m.paid) needMember(m, 'the usage read')
    const out = views.usage(String(ctx.params.id))
    if (!out) throw new ApiError(404, 'not_found', 'That prop isn’t on the board.')
    if (ctx.cache) ctx.cache = { ...ctx.cache, priv: true }
    return out
  })
  r.get('/props/:id/lineup', { tier: t('lineup'), cache: C(120, 300, 900) }, async (ctx) => {
    if (!parsePropId(ctx.params.id)) throw new ApiError(400, 'bad_prop', 'That prop id is not valid.')
    const out = await lineups.forProp(ctx.params.id)
    if (!out) throw new ApiError(404, 'not_found', 'That prop is not on the board right now.')
    if (!out.view) ctx.cache = C(60, 60, 120)
    return out
  })
  r.get('/games/:id/h2h', { tier: t('games'), cache: C(60, 60, 240) }, (ctx) => {
    if (!/^\d{6,12}$/.test(ctx.params.id)) throw new ApiError(400, 'bad_game', 'Bad game id.')
    const out = views.h2h(ctx.params.id)
    if (!out) throw new ApiError(404, 'not_found', `That game is not on the ${engine.sport?.calendar === 'day' ? 'current' : 'this week’s'} slate.`)
    return out
  })
  r.get('/games/:id', { tier: t('games'), cache: C(10, 10, 30) }, (ctx) => {
    if (!/^\d{6,12}$/.test(ctx.params.id)) throw new ApiError(400, 'bad_game', 'Bad game id.')
    const out = views.game(ctx.params.id)
    if (!out) throw new ApiError(404, 'not_found', `That game is not on the ${engine.sport?.calendar === 'day' ? 'current' : 'this week’s'} slate.`)
    if (out.game.status.state === 'in') ctx.cache = { ...(ctx.cache || {}), maxAge: 4, sMaxAge: 4, swr: 10 }
    return out
  })
  r.get('/players/:id', { tier: t('players'), cache: C(30, 60, 180) }, (ctx) => {
    if (!/^\d{3,12}$/.test(ctx.params.id)) throw new ApiError(400, 'bad_player', 'Bad player id.')
    const out = views.player(ctx.params.id)
    if (!out) throw new ApiError(404, 'not_found', 'No player with that id on this slate.')
    return out
  })
  r.get('/live', { tier: t('live'), cache: C(4, 4, 10) }, () => views.live())
  r.get('/track', { tier: t('track'), cache: C(4, 4, 10) }, (ctx) => {
    const ids = String(ctx.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean)
    if (!ids.length || ids.length > 40) throw new ApiError(400, 'bad_ids', 'Send 1 to 40 prop ids.')
    return views.track(ids)
  })
  r.get('/search', { tier: t('search'), cache: C(30, 60, 300) }, (ctx) => views.search(String(ctx.query.q || '').slice(0, 60)))
  r.get('/dvp', { tier: t('dvp'), cache: C(120, 300, 900) }, () => views.dvp())
  r.get('/rankings', { tier: t('rankings'), cache: C(30, 60, 180) }, () => views.rankings())

  /**
   * A ticket for the stream (EventSource can't send the sign-in header): needed when reads need
   * sign-in, and how a member's stream gets the members-only topics. It carries the plan, checked
   * here on the server.
   */
  r.get('/ticket', { selfAuth: true }, async (ctx) => {
    ctx.cache = null
    const required = readsNeedAuth()
    const signedIn = Boolean(ctx.req.headers?.authorization)
    if (!required && !signedIn) return { ticket: null, required: false, paid: false }
    const m = await memberOf(ctx.req)
    if (required && !m.user) throw new ApiError(401, 'signin', 'Sign in to get live updates.')
    if (!m.user && !m.paid) return { ticket: null, required, paid: false }
    return { ticket: signTicket({ uid: m.user?.uid || null, paid: m.paid }), required, paid: m.paid, ttlMs: 10 * 60_000 }
  })

  /**
   * The movement ticker on PropPickz's posted picks. Members get it live (and on the stream);
   * everyone else gets a snapshot at least 30 minutes old to look at through the glass. Decided
   * here, so the live list never reaches a free browser.
   */
  /**
   * Live signals: in-game value candidates with their notes (members), and the public record of
   * every graded candidate (everyone).
   */
  r.get('/signals', { selfAuth: true }, async (ctx) => {
    if (!engine.signals) throw new ApiError(503, 'no_signals', 'Live signals are off on this server.')
    const m = await memberOf(ctx.req)
    ctx.cache = { maxAge: m.paid ? 0 : 20, priv: true }
    const out = await engine.signals.view()
    return m.paid ? { ...out, locked: false } : { sport: out.sport, at: out.at, locked: true, count: out.live.length, record: out.record }
  })

  /** RotoWire's latest on one player (when that layer is on): headlines for everyone, the notes for members. */
  r.get('/players/:id/news', { selfAuth: true }, async (ctx) => {
    if (!/^\d{1,12}$/.test(String(ctx.params.id))) throw new ApiError(400, 'bad_player', 'Bad player id.')
    const m = await memberOf(ctx.req)
    ctx.cache = { maxAge: m.paid ? 30 : 60, priv: true }
    return { id: String(ctx.params.id), locked: !m.paid, news: views.newsFor(ctx.params.id, { member: m.paid, limit: 4 }) }
  })

  /** Lineup and injury news: every change on the report, with notes on what it means (members). */
  r.get('/news', { selfAuth: true }, async (ctx) => {
    if (!engine.news) throw new ApiError(503, 'no_news', 'News is off on this server.')
    const m = await memberOf(ctx.req)
    ctx.cache = { maxAge: 20, priv: true }
    return engine.news.view({ member: m.paid })
  })

  r.get('/ticker', { selfAuth: true }, async (ctx) => {
    if (!engine.ticker) throw new ApiError(503, 'no_ticker', 'The ticker is off on this server.')
    const m = await memberOf(ctx.req)
    if (readsNeedAuth() && !m.user) throw new ApiError(401, 'signin', 'Sign in to see this.')
    const paid = m.paid
    // one URL, two answers: never shared between people
    ctx.cache = { maxAge: paid ? 0 : 30, priv: true }
    return paid ? engine.ticker.live() : engine.ticker.delayed()
  })

  r.get('/stream', { selfAuth: true }, async (ctx) => {
    const { req, res } = ctx
    const tk = ctx.query.ticket ? verifyTicket(String(ctx.query.ticket)) : null
    if (readsNeedAuth() && !tk) throw new ApiError(401, 'signin', 'Sign in again to get live updates.')
    // members-only topics need a ticket from a member; anyone else's stream just goes without them
    const member = Boolean(tk?.paid) || (authMode() === 'optional' && !paywallOn())
    const list = [...new Set(String(ctx.query.topics || 'scoreboard').split(',').map((s) => s.trim()))].filter((x) => TOPIC_RE.test(x) && topicAllowed(x) && (member || !PAID_TOPICS.has(x))).slice(0, 12)
    if (!list.length) {
      res.statusCode = 204
      res.end()
      return RAW
    }
    const hub = engine.hub
    if (!hub) throw new ApiError(503, 'no_stream', 'Live updates are off on this server.')
    const client = hub.stream(req, res, {
      list,
      owner: clientIp(req),
      initial: (topic) => {
        if (topic === 'scoreboard') return views.strip()
        if (topic === 'ticker') return engine.ticker?.initial() || null
        if (topic.startsWith('game:')) {
          const g = views.liveGame(topic.slice(5))
          return g && g.status.state !== 'pre' ? g : null
        }
        return null
      },
      // a stream ends a little before the platform would cut it (Vercel: 300 s), and the
      // browser reconnects on its own
      maxDurationMs: envInt('APEX_STREAM_MAX_SECONDS', process.env.VERCEL ? 280 : 1800, { min: 30, max: 7200 }) * 1000,
    })
    if (!client) throw new ApiError(429, 'streams', 'Too many live connections right now. Updates will keep coming every few seconds instead.', { retryAfter: 60 })
    engine.onSubscribersChanged?.(hub.stats().clients)
    req.on('close', () => engine.onSubscribersChanged?.(hub.stats().clients))
    return RAW
  })

  // Parlay simulator: 10,000-100,000 runs of the slip on the PropPickz distributions. Pro.
  const simLimiter = createLimiter({ burst: 12, perSec: 1 / 3 })
  // Members only, passes on sale or not (like the model reads)
  r.post('/sim', { tier: t('sim') }, async (ctx) => {
    ctx.cache = null
    const m = await memberOf(ctx.req)
    if (!m.paid) needMember(m, 'the parlay simulator')
    const who = m.user?.uid || ctx.user?.uid || clientIp(ctx.req)
    const lim = simLimiter.take(who)
    if (!lim.ok) throw new ApiError(429, 'rate', 'A few seconds between simulations, please.', { retryAfter: lim.retryAfter })
    const body = ctx.req.body || {}
    const ids = Array.isArray(body.legs) ? [...new Set(body.legs.map(String))] : []
    if (!ids.length || ids.length > 12) throw new ApiError(400, 'bad_legs', 'Simulate 1 to 12 legs.')
    const { rows, missing } = legRows(ids)
    if (missing.length) throw new ApiError(404, 'no_prop', `${missing.length === 1 ? 'One leg isn’t' : `${missing.length} legs aren’t`} on the board anymore. Remove ${missing.length === 1 ? 'it' : 'them'} and try again.`, { legs: missing })
    // the slip's quick same-game check (10,000 runs, no bankroll) is free; a full run costs credits
    const quick = body.quick === true
    const iterations = quick ? 10_000 : [10_000, 25_000, 50_000, 100_000].includes(Number(body.iterations)) ? Number(body.iterations) : 10_000
    const price = !quick && Number.isFinite(Number(body.price)) && Math.abs(Number(body.price)) >= 100 ? Math.round(Number(body.price)) : null
    const bets = Math.min(1000, Math.max(10, Math.round(Number(body.bets) || 100)))
    const seed = Math.floor(Math.random() * 2 ** 31)
    const action = iterations >= 50_000 || rows.length > 6 ? 'simLarge' : 'sim'
    // one charge per tap: the page sends a key per run, so a retry or double tap is free
    const runKey = /^[A-Za-z0-9_-]{8,40}$/.test(String(body.runKey || '')) ? String(body.runKey) : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    const key = `sim:${runKey}`
    const charge = !quick && credits ? await credits.spend(m.user, action, { key }) : null
    const t0 = Date.now()
    try {
      const out = simulateSlip(rows, { iterations, price, bets, seed })
      if (!quick) credits?.measure(action, { ms: Date.now() - t0, credits: charge?.cost || 0 })
      return { ...out, at: Date.now(), credits: charge ? { cost: charge.cost, left: charge.left, warn: charge.warn, free: Boolean(charge.free) } : null }
    } catch (e) {
      if (charge && !charge.free) await credits.refund(m.user, key).catch(() => {})
      throw e
    }
  })

  // Parlay builder: a risk profile, a leg count and target odds in; up to three parlays out, each
  // played out in the simulation, with other legs that fit for every slot. Members, a credit a
  // build (no charge when nothing fits). Swapping a leg is re-checked with the free quick sim.
  const buildLimiter = createLimiter({ burst: 6, perSec: 1 / 5 })
  // how long a build waits for a fresh instance to load the players' games before asking for a retry
  const BUILD_WARM_MS = envInt('APEX_BUILD_WARM_MS', 12_000, { min: 0, max: 45_000 })
  r.get('/build/profiles', { tier: 'free', cache: C(600) }, () => ({ sport: home, profiles: profilesView(), legs: LEG_RANGE, target: TARGET_RANGE }))
  r.post('/build', { tier: t('build') }, async (ctx) => {
    ctx.cache = null
    const m = await memberOf(ctx.req)
    if (!m.paid) needMember(m, 'the parlay builder')
    const q = readRequest(ctx.req.body || {})
    if (q.error) throw new ApiError(400, 'bad_build', q.error)
    if (q.keep.some((id) => !parsePropId(id)) || q.avoid.some((id) => !parsePropId(id))) throw new ApiError(400, 'bad_prop', 'One of those legs isn’t a prop id.')
    // one charge per tap: a retry or a double tap with the same key is free
    const runKey = /^[A-Za-z0-9_-]{8,40}$/.test(String(ctx.req.body?.runKey || '')) ? String(ctx.req.body.runKey) : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    const key = `build:${runKey}`
    // someone out of credits hears it now, not after the wait below (nothing is taken here)
    const pre = credits?.check ? await credits.check(m.user, 'build', { key }) : null
    // A fresh server instance has only some of the players' games loaded, and every leg is screened
    // on the games behind it (Safe wants 8): built on half a board, Safe finds nothing and the rest
    // build from a few props. So those load first; a board still loading builds nothing and costs
    // nothing, and the page asks again in a moment (each ask moves the loading on).
    let ready = engine.readiness ? engine.readiness() : null
    if (ready && !ready.ready && engine.warmLogs && BUILD_WARM_MS) ready = await engine.warmLogs(BUILD_WARM_MS)
    if (ready && !ready.ready) throw new ApiError(503, 'warming', `Loading every player’s games first (${ready.have} of ${ready.wanted}). No credit is used until your parlay is ready.`, { retryAfter: 2, have: ready.have, wanted: ready.wanted })
    const lim = buildLimiter.take(m.user?.uid || clientIp(ctx.req))
    if (!lim.ok) throw new ApiError(429, 'rate', 'A few seconds between builds, please.', { retryAfter: lim.retryAfter })
    const t0 = Date.now()
    const out = views.build(q)
    if (out.status === 'error') throw new ApiError(400, out.code || 'bad_build', out.reason)
    if (!out.builds.length) {
      // nothing was built: nothing is taken
      return { sport: home, at: Date.now(), request: q, ...out, credits: credits ? { cost: 0, charged: false, left: pre?.left ?? null, free: Boolean(pre?.free) } : null }
    }
    // the credit is taken only once the parlays are in hand, so a build that fails or times out
    // costs nothing, and one whose answer never arrived can be asked for again (same key) for free
    const charge = credits ? await credits.spend(m.user, 'build', { key }) : null
    credits?.measure('build', { ms: Date.now() - t0, credits: charge?.cost || 0 })
    return { sport: home, at: Date.now(), request: q, ...out, credits: charge ? { cost: charge.cost, charged: Boolean(charge.cost), repeat: Boolean(charge.already), left: charge.left, warn: charge.warn, free: Boolean(charge.free) } : null }
  })

  /**
   * Who may spend an AI read (it costs OpenAI money): the admin, and members holding a real Pro
   * or Elite pass, whether passes are on sale or not. An invite code alone doesn't unlock it,
   * and the daily allowance always applies. Open only in local dev without Firebase. Takes one
   * read off today's allowance; `refund()` gives it back when nothing was produced.
   */
  async function aiGate(req, res, { what = 'model reads', limiterFor = insightLimiter, charge = true } = {}) {
    let user
    let ent = null
    if (authMode() === 'optional' && !paywallOn()) {
      // local `npm run dev` without Firebase: the AI is open, like the analyzer
      user = (await auth.identify(req).catch(() => null)) || { uid: `dev:${clientIp(req)}` }
    } else {
      user = await auth.identify(req)
      if (!user) throw new ApiError(401, 'signin', `Sign in to use ${what}.`, { need: 'pro' })
      if (billing?.aiAccess) {
        const g = await billing.aiAccess(user)
        if (!g.allowed) throw new ApiError(402, 'upgrade', 'Model reads are for members with a Pro or Elite pass.', { need: 'pro', plan: g.ent?.plan || 'free', status: g.ent?.status || null })
        ent = g.ent
      } else if (!user.admin) {
        throw new ApiError(402, 'upgrade', 'Model reads are for members with a Pro or Elite pass.', { need: 'pro' })
      }
    }
    if (!charge) return { user, refund: async () => {} }
    const lim = limiterFor.take(user.uid)
    if (!lim.ok) throw new ApiError(429, 'slow_down', 'One at a time. Try again in a few seconds.', { retryAfter: lim.retryAfter })
    let usage = null
    if (ent && billing) {
      usage = await billing.useQuota(user, ent, 'aiReads')
      if (usage.limit != null) res.setHeader('X-Apex-Usage', `${usage.used}/${usage.limit}`)
    }
    return {
      user,
      refund: async () => {
        if (usage?.limit != null) await billing.refundQuota(user, 'aiReads').catch(() => {})
      },
    }
  }
  const AI_OFF = 'Model reads aren’t set up on this server (OPENAI_API_KEY).'
  const intel = createIntel({ engine, ai, store: engine.store })

  /**
   * Game intel: official injuries plus this week's reputable public reporting, tied to the props
   * it moves. One scan per game per day, stored and served to every member; the member whose
   * request writes it uses one AI read. Only the admin can force a rescan.
   */
  r.post('/intel', { selfAuth: true }, async (ctx) => {
    const { req, res } = ctx
    ctx.cache = null
    const gameId = String(req.body?.gameId || '')
    if (!/^\d{6,12}$/.test(gameId)) throw new ApiError(400, 'bad_game', 'That game id is not valid.')
    if (!views.game(gameId)) throw new ApiError(404, 'not_found', 'That game is not on the schedule.')
    const who = await aiGate(req, res, { what: 'game intel', charge: false })
    const wantFresh = req.body?.fresh === true && Boolean(who.user?.admin)
    const hit = wantFresh ? null : await intel.cachedFor(gameId)
    if (hit) return { ...hit.data, at: hit.at, cached: true }
    if (!ai.ready()) throw new ApiError(503, 'ai_off', AI_OFF)
    const gate = await aiGate(req, res, { what: 'game intel', limiterFor: intelLimiter })
    try {
      const e = await intel.get(gameId, { fresh: wantFresh })
      if (e?.cached) await gate.refund()
      return { ...e.data, at: e.at, cached: Boolean(e.cached) }
    } catch {
      await gate.refund()
      throw new ApiError(502, 'intel_failed', 'The intel scan failed. Your allowance was not used; try again in a minute.')
    }
  })

  /**
   * Line shopping for a slip: every book's price per leg and for the parlay, with links. Free.
   * The feed only buys games within 30 hours of kickoff by itself, but the books post props
   * days ahead, so the slip's own games are priced here first (a bounded wait; a slower fetch
   * still lands for the next look). That costs credits, so one visitor can't do it often.
   */
  const shopPriceLimiter = createLimiter({ burst: 8, perSec: 1 / 15 })
  const leagueOf = (x) => (String(x).includes(':') ? String(x).split(':')[0] : home)
  r.post('/shop', { tier: t('shop') }, async (ctx) => {
    ctx.cache = null
    const body = ctx.req.body || {}
    const ids = Array.isArray(body.legs) ? [...new Set(body.legs.map(String))] : []
    if (!ids.length || ids.length > 12) throw new ApiError(400, 'bad_legs', 'Shop 1 to 12 legs.')
    let { raw, missing } = legRows(ids)
    if (missing.length) throw new ApiError(404, 'no_prop', 'One of those legs isn’t on the board anymore.', { legs: missing })
    const games = new Map()
    ids.forEach((x, i) => {
      const k = leagueOf(x)
      if (!games.has(k)) games.set(k, new Set())
      games.get(k).add(raw[i].gameId)
    })
    let priced = false
    if (body.fresh !== false && shopPriceLimiter.take(clientIp(ctx.req)).ok) {
      const work = Promise.all([...games].map(([k, set]) => engineFor(k)?.priceNow?.([...set]).catch(() => false)))
      const got = await Promise.race([work, new Promise((res) => setTimeout(() => res(null), 6000).unref?.())])
      if (Array.isArray(got) && got.some(Boolean)) {
        priced = true
        ;({ raw } = legRows(ids))
      }
    }
    // "oddsFeed": the many-book feed is on for every league on the slip (without it, the prices
    // are the one book ESPN carries)
    const feed = [...games.keys()].every((k) => Boolean(engineFor(k)?.status().odds?.enabled))
    // each leg's other lines, from its own league's prices
    const lineIdx = new Map()
    const linesOf = (k) => {
      if (!lineIdx.has(k)) {
        const w = engineFor(k)?.wh
        lineIdx.set(k, linesIndex(w?.priceMap ? w.priceMap() : w?.prices))
      }
      return lineIdx.get(k)
    }
    const legLeague = new Map(raw.map((row, i) => [row, leagueOf(ids[i])]))
    return { ...shop(raw, { lines: (row) => linesOf(legLeague.get(row)) }), oddsFeed: feed, priced, at: engine.wh.at.odds || null }
  })

  // ---- the 3-Leg Lock ---------------------------------------------------------------------------
  const ledger = createLedger({ engine, store: engine.store, now: engine.now })
  const tickLedger = () => ledger.maybeTick().catch(() => {})

  /** This week's lock under the PropPickz rules (or a Pass, with the reason). Pro. */
  r.get('/lock', { tier: t('lock'), cache: C(30, 30, 120) }, async () => {
    const out = views.lock()
    await ledger.record(out).catch(() => {})
    tickLedger()
    return out
  })

  /**
   * The season ledger. Free: the record is public. This week's lock stays hidden from free
   * plans until its first leg kicks off.
   */
  r.get('/lock/ledger', { tier: 'free', cache: C(30, 30, 120) }, async (ctx) => {
    // this week's entry exists even before anyone with Pro opens the lock
    await ledger.record(views.lock()).catch(() => {})
    await tickLedger()
    const out = await ledger.season()
    const a = await accessFor(ctx.req).catch(() => ({ tier: 'free' }))
    const full = atLeast(a.tier, 'pro')
    if (paywallOn()) ctx.cache = { ...C(30, 30, 120), priv: true }
    return {
      ...out,
      weeks: out.weeks.map((w) => (full || w.frozen || !w.lock ? w : { ...w, lock: { hidden: true, legs: w.lock.legs.length } })),
      full,
    }
  })

  /**
   * AI read of one prop. Members with a Pro or Elite pass. A read is written once and shared: the
   * next member who opens the same prop (same line and prices, same day) gets it back without a
   * new AI call and without using their allowance.
   */
  const reads = createReadCache({ store: engine.store, sport: engine.sport })
  r.post('/insight', { selfAuth: true }, async (ctx) => {
    const { req, res } = ctx
    ctx.cache = null
    const propId = String(req.body?.propId || '')
    if (!parsePropId(propId)) throw new ApiError(400, 'bad_prop', 'That prop id is not valid.')
    const pctx = views.propContext(propId)
    const key = pctx && ai.ready() ? readKey(pctx, engine.sport, ai.model('insight')) : null
    const hit = key ? await reads.get(key) : null
    const gate = await aiGate(req, res, { charge: !hit })
    const out = await streamPropInsight({ propId, views, res, ai, sport: engine.sport, cached: hit, onDone: key ? (text) => reads.set(key, text) : null })
    if (!out.produced || out.cached) await gate.refund()
    return RAW
  })

  /**
   * Parlay check: legs from the board, typed out, or a betslip screenshot. Reads the slip,
   * matches it to the board, simulates it, then the AI keeps or cuts each leg. One AI read.
   */
  r.post('/check', { selfAuth: true }, async (ctx) => {
    const { req, res } = ctx
    ctx.cache = null
    const body = req.body || {}
    const ids = Array.isArray(body.legs) ? [...new Set(body.legs.map(String))].slice(0, 12) : []
    const text = typeof body.text === 'string' ? body.text.trim().slice(0, MAX_TEXT) : ''
    const image = body.image ? cleanImage(body.image) : null
    if (body.image && !image) throw new ApiError(400, 'bad_image', 'Upload a JPEG, PNG or WebP screenshot under 1.2 MB.')
    if (!ids.length && !text && !image) throw new ApiError(400, 'empty', 'Add legs from the board, paste your slip, or upload a screenshot.')
    // slip legs can come from several leagues ("nba:<id>"); each is read on its own league's board
    const refs = ids.map((ref) => {
      const i = ref.indexOf(':')
      const k = i > 0 ? ref.slice(0, i) : home
      return { ref, key: k, id: i > 0 ? ref.slice(i + 1) : ref, eng: engineFor(k) }
    })
    if (refs.some((x) => !x.eng || !parsePropId(x.id))) throw new ApiError(400, 'bad_legs', 'One of those legs is not a valid prop.')
    if (!ai.ready()) throw new ApiError(503, 'ai_off', AI_OFF)
    const gate = await aiGate(req, res, { what: 'parlay checks', limiterFor: checkLimiter })
    let matched = refs.map((x) => ({ id: x.id, key: x.key, eng: x.eng, ref: x.ref, odds: null }))
    let unmatched = []
    let notes = ''
    let parlayOdds = Number.isFinite(Number(body.price)) && Math.abs(Number(body.price)) >= 100 ? Math.round(Number(body.price)) : null
    const prices = body.prices && typeof body.prices === 'object' ? body.prices : {}
    const priceOf = (m) => Number(prices[m.ref ?? m.id] ?? prices[m.id])
    matched = matched.map((m) => ({ ...m, odds: Number.isFinite(priceOf(m)) && Math.abs(priceOf(m)) >= 100 ? Math.round(priceOf(m)) : null }))
    try {
      if (text || image) {
        const ex = await extractLegs({ ai, text, image, sport: engine.sport })
        const found = matchLegs(ex.legs, engine)
        const seen = new Set(matched.map((m) => `${m.key}:${m.id}`))
        matched = [...matched, ...found.matched.filter((m) => !seen.has(`${home}:${m.id}`)).map((m) => ({ ...m, key: home, eng: engine }))].slice(0, 12)
        unmatched = found.unmatched
        notes = ex.notes
        if (parlayOdds == null) parlayOdds = ex.parlayOdds
      }
      matched = matched.filter((m) => (m.eng || engine).views.findProp(m.id))
    } catch (e) {
      await gate.refund()
      throw e instanceof ApiError ? e : new ApiError(502, 'read_failed', 'Could not read that slip. Try again, or paste it as text.')
    }
    if (!matched.length) {
      await gate.refund()
      throw new ApiError(422, 'no_legs', unmatched.length ? 'None of those legs are on the board right now.' : `No ${engine.sport?.name || 'NFL'} player props found on that slip.`, { unmatched, notes })
    }
    const out = await streamParlayCheck({ engine, matched, unmatched, parlayOdds, notes, res, ai })
    if (!out.produced) await gate.refund()
    return RAW
  })

  return r
}
