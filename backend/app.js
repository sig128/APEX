// The PropPickz API as one Express app, shared by backend/server.js (always-on daemon) and
// functions/index.js (Cloud Functions, lazy engine).
import crypto from 'node:crypto'
import express from 'express'
import cors from 'cors'
import { createHttp } from './src/lib/http.js'
import { createAi, chatWebSearch, scrubKeys } from './src/ai/llm.js'
import { createStore } from './src/lib/store.js'
import { createHub } from './src/lib/hub.js'
import { log, errText } from './src/lib/log.js'
import { ApiError, clientIp } from './src/lib/router.js'
import { createEngine, oddsLeagues } from './src/nfl/engine.js'
import { createNflverse } from './src/nfl/tendencies/index.js'
import { createRotowire } from './src/rotowire/index.js'
import { feedsAdminRoutes } from './src/rotowire/routes.js'
import { createNflRouter } from './src/nfl/routes.js'
import { SPORTS, SPORT_KEYS } from './src/sports/index.js'
import { createBilling } from './src/billing/service.js'
import { billingConfig } from './src/billing/config.js'
import { billingRoutes } from './src/billing/routes.js'
import { createCredits } from './src/billing/credits.js'
import { createBreakdowns } from './src/breakdown/service.js'
import { createPush, pushConfig } from './src/push/service.js'
import { apnsConfig } from './src/push/apns.js'
import { createEraser, deleteFirebaseUser } from './src/members/erase.js'
import { legendFor } from './src/learn/content.js'
import { breakdownRoutes } from './src/breakdown/routes.js'
import { createPicks } from './src/picks/service.js'
import { createIntegrity } from './src/picks/integrity.js'
import { createGroups } from './src/picks/groups.js'
import { picksRoutes } from './src/picks/routes.js'
import { createMembers } from './src/members/service.js'
import { membersRoutes } from './src/members/routes.js'
import { createOperatorIcons } from './src/members/operatorIcons.js'
import { createMailer } from './src/members/mail.js'
import { createContests } from './src/contests/service.js'
import { contestsRoutes } from './src/contests/routes.js'
import { createModelTest } from './src/modeltest/service.js'
import { modelTestRoutes } from './src/modeltest/routes.js'
import { createAccess } from './src/security/access.js'
import { defaultAuthInstance, authMode } from './src/security/auth.js'
import { createLimiter } from './src/security/rateLimit.js'
import { parseChatBody, handleChatStream, setGameContextProvider, openNdjson, writeStoredAnalysis, sendStoredAnalysis } from './streamChat.js'
import { createSharedAnalyses, gameKey } from './src/ai/shared.js'
import { registerAdminSportsRoutes } from './adminSportsRoutes.js'
import { createAdminMetrics } from './src/admin/metrics.js'
import { adminRoutes, cronHandler } from './src/admin/routes.js'
import { createAdminLock } from './src/admin/session.js'
import { createCalibration } from './src/calibration/service.js'
import { calibrationRoutes } from './src/calibration/routes.js'
import { getDisabledSportKeys } from './sportsConfig.js'
import {
  handleMlbPlayerPropsShowcaseRequest,
  handleMlbPlayerPropsBoardRequest,
  handleMlbPropLadderRequest,
  handleOddsEventsRequest,
  handleOddsUpcomingRequest,
  setOddsBudget,
} from './oddsEvents.js'
import { takeOddsCredits } from './src/lib/oddsBudget.js'
import { oddsKeys, splitKeys } from './src/providers/oddsapi/keys.js'
import { nameKey, envInt } from './src/lib/util.js'
import { renderUserHead } from './src/picks/og.js'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The built site's index.html, when it ships next to the API (Cloud Functions: copied to
// functions/apex/web/ at deploy) so shared /u/handle links get their own preview card.
const WEB_INDEX = process.env.APEX_WEB_INDEX || path.join(path.dirname(fileURLToPath(import.meta.url)), 'web', 'index.html')
let webIndex
function indexHtml() {
  if (webIndex === undefined) {
    try {
      webIndex = fs.readFileSync(WEB_INDEX, 'utf8')
    } catch {
      webIndex = null
    }
  }
  return webIndex
}

async function lookupUidByEmail(email) {
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const { getApps, initializeApp } = await import('firebase-admin/app')
    if (!getApps().length) initializeApp()
    const u = await getAuth().getUserByEmail(email)
    return u?.uid || null
  } catch {
    return null
  }
}

/** Everyone who has signed in (Firebase Auth), for the admin page. null when there's no Firebase. */
async function listAuthUsers(max = 5000) {
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const { getApps, initializeApp } = await import('firebase-admin/app')
    if (!getApps().length) initializeApp()
    const out = []
    let token
    do {
      const page = await getAuth().listUsers(1000, token)
      for (const u of page.users) {
        out.push({
          uid: u.uid,
          email: u.email || null,
          name: u.displayName || null,
          photo: u.photoURL || null,
          created: Date.parse(u.metadata?.creationTime) || null,
          lastSeen: Date.parse(u.metadata?.lastRefreshTime || u.metadata?.lastSignInTime) || null,
          disabled: Boolean(u.disabled),
        })
      }
      token = page.pageToken
    } while (token && out.length < max)
    return out
  } catch (e) {
    log.warn('listing sign-ins failed', { err: errText(e) })
    return null
  }
}

function corsOptions() {
  const extra = String(process.env.APEX_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)
  const dev = [/^https?:\/\/localhost(:\d+)?$/, /^https?:\/\/127\.0\.0\.1(:\d+)?$/]
  // the iPhone app's screens load from inside the app (capacitor://localhost) and call the API
  // on proppickz.com; requests carry a Bearer token, never cookies, so allowing it opens nothing
  const app = ['capacitor://localhost', 'ionic://localhost']
  return {
    origin(origin, cb) {
      if (!origin) return cb(null, true) // same-origin (Hosting rewrites) and server-to-server
      if (app.includes(origin)) return cb(null, true)
      let host = ''
      try {
        host = new URL(origin).hostname
      } catch {
        return cb(null, false)
      }
      if (dev.some((re) => re.test(origin)) || extra.includes(origin) || /\.web\.app$|\.firebaseapp\.com$/.test(host)) return cb(null, true)
      cb(null, false)
    },
    exposedHeaders: ['ETag', 'Retry-After', 'X-Apex-Usage'],
    maxAge: 600,
  }
}

/** Plain-text PropPickz data for the AI game analyzer (NFL only). */
/** APEX_SPORTS=nfl,nba,... picks the leagues (all of them by default). */
function enabledSports() {
  const raw = String(process.env.APEX_SPORTS || '').trim()
  const list = raw ? raw.split(',').map((x) => x.trim().toLowerCase()).filter((x) => SPORT_KEYS.includes(x)) : SPORT_KEYS
  return [...new Set(['nfl', ...list])]
}

function gameContextFrom(engine) {
  return (game) => {
    const wh = engine.wh
    const want = [nameKey(game.homeTeam), nameKey(game.awayTeam)]
    const g = [...wh.games.values()].find((x) => want.includes(nameKey(x.home?.name)) && want.includes(nameKey(x.away?.name)))
    if (!g) return ''
    const view = engine.views.game(g.id)
    if (!view) return ''
    const lines = []
    if (view.odds) lines.push(`Market: ${view.odds.details || ''} | total ${view.odds.total ?? '?'} | ML ${view.odds.homeMl ?? '?'} / ${view.odds.awayMl ?? '?'}`)
    for (const side of [view.away, view.home]) {
      lines.push(`${side.team.abbr} ${side.form?.record || ''} (${side.form?.ppg ?? '?'} pts for, ${side.form?.papg ?? '?'} against per game). Last 5: ${(side.form?.last5 || []).map((x) => x.result).join('')}`)
      const inj = side.injuries.filter((i) => i.severity === 'out' || i.severity === 'doubtful').slice(0, 8)
      if (inj.length) lines.push(`  Out/doubtful: ${inj.map((i) => `${i.name} (${i.pos}, ${i.status})`).join(', ')}`)
      for (const t of side.trends.slice(0, 3)) lines.push(`  Trend: ${t.text}`)
    }
    lines.push('Top PropPickz props (probability, fair odds, recent hit rates):')
    for (const p of view.props.slice(0, 18)) lines.push(`  ${p.name} (${p.pos} ${p.teamAbbr}) ${p.label}: ${(p.prob * 100).toFixed(0)}%, fair ${p.fair}, L5 ${p.l5 ? `${p.l5.hits}/${p.l5.n}` : '-'}, L10 ${p.l10 ? `${p.l10.hits}/${p.l10.n}` : '-'}, score ${p.score}`)
    return lines.join('\n')
  }
}

export function createApexApp({
  engineMode = 'daemon',
  getFirestore,
  store: storeIn,
  auth = defaultAuthInstance,
  billing: billingIn,
  http: httpIn,
  // the AI: OpenAI when its key is set, else Anthropic (see src/ai/llm.js)
  openaiKey = () => process.env.OPENAI_API_KEY,
  anthropicKey = () => process.env.ANTHROPIC_API_KEY,
  ai: aiIn,
  adminKey = () => process.env.ADMIN_SPORTS_KEY,
  // who has signed in, for the admin page (tests pass their own)
  listUsers = listAuthUsers,
  // deleting an account removes the Firebase sign-in last (tests pass their own)
  deleteAuthUser = deleteFirebaseUser,
  // THE_ODDS_API_KEY, then THE_ODDS_API_KEY_BACKUP for when the first is refused or out of credits
  oddsKey = () => oddsKeys().join(','),
  // the usage and coaching layer's data (nflverse). Off when the app is handed its own http
  // (tests, offline fixtures) unless one is passed; APEX_TENDENCIES=off switches it off.
  nflverse,
  // RotoWire: the key from the admin page (kept in the store) or ROTOWIRE_API_KEY. Tests pass
  // their own client; APEX_ROTOWIRE=off switches the layer off.
  rotowire: rotowireIn,
  now,
} = {}) {
  const app = express()
  app.disable('x-powered-by')
  app.use(cors(corsOptions()))
  app.use(express.json({ limit: '2mb' }))
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
    next()
  })

  const http = httpIn || createHttp({})
  const ai = aiIn || createAi({ openaiKey, anthropicKey })
  const engineStore = storeIn || createStore({ getFirestore })
  // streams per instance: room left for ordinary requests on Cloud Functions (250 slots) and
  // under Vercel's 1,024 open files per instance
  const hub = createHub({ maxClients: envInt('APEX_MAX_STREAMS', process.env.K_SERVICE ? 180 : process.env.VERCEL ? 400 : 2000, { min: 1, max: 100_000 }), maxPerOwner: envInt('APEX_MAX_STREAMS_PER_IP', 6, { min: 1, max: 1000 }) })
  let oddsApiKey = null
  try {
    oddsApiKey = oddsKey() || null
  } catch {
    oddsApiKey = null
  }
  const tendencies = nflverse !== undefined ? nflverse : httpIn || process.env.APEX_TENDENCIES === 'off' ? null : createNflverse()
  const rotowire = rotowireIn !== undefined ? rotowireIn : process.env.APEX_ROTOWIRE === 'off' ? null : createRotowire({ http, store: engineStore, ...(now ? { now } : {}) })
  const engine = createEngine({ mode: engineMode, http, store: engineStore, hub, oddsApiKey, tendencies, rotowire, ...(now ? { now } : {}) })
  // the other leagues: same engine and analytics, their own live hub, started on first use
  const engines = { nfl: engine }
  for (const key of enabledSports()) {
    if (key === 'nfl') continue
    const h = createHub({ maxClients: envInt('APEX_MAX_STREAMS_OTHER', process.env.K_SERVICE ? 60 : process.env.VERCEL ? 120 : 600, { min: 1, max: 100_000 }), maxPerOwner: envInt('APEX_MAX_STREAMS_PER_IP', 6, { min: 1, max: 1000 }) })
    engines[key] = createEngine({ mode: engineMode === 'daemon' ? 'lazy' : engineMode, http, store: engineStore, hub: h, sport: key, oddsApiKey, rotowire, ...(now ? { now } : {}) })
  }
  const billing = billingIn || createBilling({ getFirestore, store: engineStore, lookupUid: lookupUidByEmail, ...(now ? { now } : {}) })
  const access = createAccess({ auth, billing })
  // credits for the heavy features; free in local dev without sign-in, like the model reads
  const credits = createCredits({ docs: billing.docs, billing, ...(now ? { now } : {}), open: () => authMode() === 'optional' && !billingConfig().paywall })
  // push notifications: results, injury news on open picks, and ticker moves for members
  const push = createPush({ docs: billing.docs, ...(now ? { now } : {}), isMember: async (uid) => (await credits.planOf({ uid }).catch(() => 'free')) !== 'free' })
  for (const [key, eng] of Object.entries(engines)) eng.onTickerEvents = (evs) => push.tickerEvents(key, evs)
  // fair play on the leaderboard: duplicate accounts and selective posting
  const integrity = createIntegrity({ docs: billing.docs, ...(now ? { now } : {}) })
  const picks = createPicks({ docs: billing.docs, engine, engines, billing, ...(now ? { now } : {}), notify: (uid, kind, payload) => push.notify(uid, kind, payload), integrity })
  // private groups with their own boards: started by members, joined by anyone with a page
  const groups = createGroups({ docs: billing.docs, picks, ...(now ? { now } : {}), isMember: async (user) => user?.admin || (await credits.planOf(user).catch(() => 'free')) !== 'free' })
  billing.onChange((uid) => {
    picks.syncPlan(uid).catch((e) => log.warn('plan sync failed', { uid, err: errText(e) }))
  })
  setGameContextProvider(gameContextFrom(engine))

  for (const [key, eng] of Object.entries(engines)) {
    const router = createNflRouter(eng, { ai, auth, access, billing, engines, credits })
    app.use(`/api/${key}`, (req, res, next) => {
      router.handle(req, res, next).catch(next)
    })
  }
  app.get('/api/sports', (req, res) => {
    res.set('Cache-Control', 'public, max-age=60, s-maxage=120').json({ sports: Object.keys(engines).map((k) => ({ key: k, name: SPORTS[k].name, title: SPORTS[k].title, calendar: SPORTS[k].calendar, offseason: SPORTS[k].offseason })) })
  })
  app.use('/api/billing', billingRoutes({ billing, access, credits, getDb: () => (typeof getFirestore === 'function' ? getFirestore() || null : null), now: now || Date.now }))
  app.use('/api/picks', picksRoutes({ picks, access, billing, groups }))
  // the admin page's numbers, and the daily run that keeps the board's record without visitors
  const metrics = createAdminMetrics({ engines, store: engineStore, billing, listUsers, ...(now ? { now } : {}) })
  const lock = createAdminLock({ store: engineStore, ...(now ? { now } : {}) })
  // weekly free-to-play contests: public at /api/contests, run from /admin under the admin password
  const contests = createContests({ docs: billing.docs, engines, ...(now ? { now } : {}) })
  const contestApi = contestsRoutes({ contests, access, lock })
  app.use('/api/contests', contestApi.public)
  app.use('/api/admin/contests', contestApi.admin)
  // our formulas against the language model on props already graded (/admin/model-test)
  const modelTest = createModelTest({ store: engineStore, ai, leagues: Object.keys(engines), ...(now ? { now } : {}) })
  app.use('/api/admin/model-test', modelTestRoutes({ lock, test: modelTest }))
  // the data feeds behind the admin password: the RotoWire key, and what it opens
  if (rotowire) app.use('/api/admin/feeds', feedsAdminRoutes({ lock, rotowire, engines }))
  // the consent screen's record, the onboarding tour's counts, feedback to the team's inbox
  const members = createMembers({ store: engineStore, mail: createMailer(), ...(now ? { now } : {}) })
  app.use('/api/members', membersRoutes({ members, access }))
  // the betting apps' current App Store icons, for the setup and the slip (members/operatorIcons.js)
  const operatorIcons = createOperatorIcons({ http, store: engineStore, ...(now ? { now } : {}) })
  app.get('/api/operators/icons', async (req, res) => {
    const { icons } = await operatorIcons.get().catch(() => ({ icons: {} }))
    res.set('Cache-Control', Object.keys(icons).length ? 'public, max-age=3600, s-maxage=21600' : 'public, max-age=300').json({ icons })
  })
  app.use('/api/admin', adminRoutes({ lock, metrics, sports: Object.keys(engines), billing, picks, members, credits, integrity }))
  // the public calibration page (src/calibration); the daily run also fingerprints the days it closed
  const calibration = createCalibration({ engines, store: engineStore, ...(now ? { now } : {}) })
  app.use('/api/calibration', calibrationRoutes({ calibration }))
  // the Bet Breakdown: your settled picks, explained from the evidence (members), and a demo
  const breakdowns = createBreakdowns({ docs: billing.docs, engines, credits, ai, calibration, ...(now ? { now } : {}) })
  app.use('/api/breakdown', breakdownRoutes({ breakdowns, access }))
  // push notifications: the public key for the browser, and each person's devices and choices
  app.get('/api/push/config', (req, res) => {
    const c = pushConfig()
    res.set('Cache-Control', 'public, max-age=300').json({ enabled: c.enabled, publicKey: c.publicKey, native: apnsConfig().enabled })
  })
  const pushUser = async (req) => {
    const a = await access.resolve(req).catch(() => null)
    if (!a?.user) throw Object.assign(new Error('Sign in to set up alerts.'), { status: 401, code: 'signin' })
    return a.user
  }
  const pushWrap = (fn) => async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      res.json(await fn(await pushUser(req), req.body || {}))
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message || 'Something went wrong.', code: e.code || 'server' })
    }
  }
  app.get('/api/push/status', pushWrap((u) => push.status(u)))
  app.post('/api/push/subscribe', pushWrap((u, b) => push.subscribe(u, { subscription: b.subscription, prefs: b.prefs, device: b.device })))
  app.post('/api/push/unsubscribe', pushWrap((u, b) => push.unsubscribe(u, { endpoint: b.endpoint, all: b.all === true })))
  app.post('/api/push/prefs', pushWrap((u, b) => push.setPrefs(u, b.prefs)))
  app.post('/api/push/test', pushWrap(async (u) => ({ sent: await push.test(u) })))
  // the iPhone app's devices (Apple's push service)
  app.post('/api/push/native/subscribe', pushWrap((u, b) => push.subscribeNative(u, { token: b.token, prefs: b.prefs, device: b.device })))
  app.post('/api/push/native/unsubscribe', pushWrap((u, b) => push.unsubscribeNative(u, { token: b.token })))

  // Deleting an account (Account → Delete account, on the website and in the app)
  const eraseAccount = createEraser({ docs: billing.docs, picks, groups, contests, push, members, integrity, deleteAuthUser })
  app.post('/api/account/delete', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const a = await access.resolve(req).catch(() => null)
      if (!a?.user || a.user.uid === 'admin') return res.status(401).json({ error: 'Sign in to delete your account.', code: 'signin' })
      if (String(req.body?.confirm || '').trim().toUpperCase() !== 'DELETE') return res.status(400).json({ error: 'Type DELETE to confirm.', code: 'confirm' })
      const out = await eraseAccount(a.user)
      log.info('account deleted', { picks: out.deleted.picks, groups: out.deleted.groups })
      res.json(out)
    } catch (e) {
      log.warn('account delete failed', { err: errText(e) })
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Deleting the account failed. Try again in a minute.', code: e.code || 'server' })
    }
  })

  // The iPhone app opens proppickz.com links itself once Apple knows the team (APPLE_TEAM_ID)
  app.get(['/.well-known/apple-app-site-association', '/apple-app-site-association'], (req, res) => {
    const team = String(process.env.APPLE_TEAM_ID || process.env.APNS_TEAM_ID || '').trim()
    const bundle = String(process.env.APNS_TOPIC || 'com.proppickz.app').trim()
    if (!/^[A-Z0-9]{10}$/.test(team)) return res.status(404).json({ error: 'Not set up.' })
    res.set('Cache-Control', 'public, max-age=3600').type('application/json')
    res.send(JSON.stringify({ applinks: { details: [{ appIDs: [`${team}.${bundle}`], components: [{ '/': '/api/*', exclude: true }, { '/': '/admin*', exclude: true }, { '/': '/*' }] }] }, webcredentials: { apps: [`${team}.${bundle}`] } }))
  })

  // Tips & Tricks: the basics for everyone, the math and strategy entries in full for members
  app.get('/api/learn', async (req, res) => {
    const a = await access.resolve(req).catch(() => null)
    const open = authMode() === 'optional' && !billingConfig().paywall
    const member = open || (a?.user ? (await credits.planOf(a.user).catch(() => 'free')) !== 'free' : false)
    res.set('Vary', 'Authorization')
    res.set('Cache-Control', req.get('authorization') ? 'private, max-age=60' : 'public, max-age=300, s-maxage=600')
    res.json(legendFor(member))
  })
  app.get('/api/cron/daily', cronHandler({ metrics: calibration.afterDaily(metrics) }))

  // ---- the AI analyzer (chat) ---------------------------------------------------------------
  // one analysis per game, written once and served to every member (see src/ai/shared.js)
  const sharedAnalyses = createSharedAnalyses({ store: engineStore, pollMs: envInt('APEX_SHARED_POLL_MS', 2500, { min: 20, max: 10_000 }) })
  const chatHourly = createLimiter({ burst: envInt('APEX_CHAT_PER_HOUR', 12, { min: 1, max: 1000 }), perSec: envInt('APEX_CHAT_PER_HOUR', 12, { min: 1, max: 1000 }) / 3600 })
  const adminHourly = createLimiter({ burst: envInt('APEX_CHAT_PER_HOUR', 12, { min: 1, max: 1000 }) * 10, perSec: (envInt('APEX_CHAT_PER_HOUR', 12, { min: 1, max: 1000 }) * 10) / 3600 })

  // A follow-up has to continue an analysis this user actually ran: the server built that
  // first message, so its fingerprint is remembered for two days and each analysis allows a
  // limited number of follow-ups. A made-up history can't spend the follow-up allowance.
  const THREAD_MS = 48 * 3600_000
  const followupsPerThread = () => envInt('APEX_FOLLOWUPS_PER_ANALYSIS', 10, { min: 1, max: 100 })
  const fingerprint = (text) => crypto.createHash('sha256').update(String(text)).digest('base64url').slice(0, 22)
  // mode: 'start' (an analysis registers its prompt), 'use' (a follow-up spends one of its
  // follow-ups), 'drop' / 'undo' (the call failed: take it back)
  async function thread(uid, first, mode) {
    const fp = fingerprint(first)
    let verdict = 'ok'
    await engineStore.update('chatThreads', uid, (cur) => {
      verdict = 'ok'
      const t = Date.now()
      const list = (cur?.list || []).filter((x) => t - x.at < THREAD_MS)
      const hit = list.find((x) => x.fp === fp)
      if (mode === 'start') {
        if (hit) return undefined
        list.push({ fp, at: t, n: 0 })
      } else if (mode === 'drop') {
        if (!hit) return undefined
        list.splice(list.indexOf(hit), 1)
      } else if (mode === 'undo') {
        if (!hit || !hit.n) return undefined
        hit.n--
      } else if (!hit) {
        verdict = 'unknown'
        return undefined
      } else if (hit.n >= followupsPerThread()) {
        verdict = 'full'
        return undefined
      } else hit.n++
      return { list: list.slice(-40) }
    })
    return verdict
  }
  // what a real conversation looks like: the analysis prompt, answers the model wrote (16k
  // tokens tops), and questions a person typed
  function followupShapeOk(messages) {
    if (!Array.isArray(messages) || messages.length < 3 || messages.length > 41) return false
    let total = 0
    for (let i = 0; i < messages.length; i++) {
      const c = typeof messages[i]?.content === 'string' ? messages[i].content : ''
      total += c.length
      const cap = i === 0 ? 100_000 : messages[i].role === 'assistant' ? 120_000 : 4_000
      if (c.length > cap) return false
    }
    return total <= 600_000
  }

  async function chatGate(req, res, next) {
    try {
      // What kind of call this is comes from how the prompt was built, never from the body: an
      // analysis prompt is written by the server from a few short game fields; anything else is
      // a follow-up and has to look like one.
      const parsed = parseChatBody(req)
      if (!parsed.ok) throw new ApiError(parsed.status, 'bad_request', parsed.error)
      req.apexParsed = parsed
      const kind = parsed.kind === 'analysis' ? 'analyses' : 'followups'
      const first = parsed.messagesForApi[0].content
      if (kind === 'followups' && !followupShapeOk(req.body?.messages)) throw new ApiError(400, 'bad_followup', 'Start with a game analysis, then ask follow-ups. Keep each question under 4,000 characters.')
      // the analyzer costs OpenAI money: the admin and members holding a real Pro or Elite pass,
      // passes on sale or not (an invite code alone doesn't unlock it), always with the daily
      // allowance. Open only in local dev without Firebase.
      let user = null
      let ent = null
      if (billingConfig().paywall || authMode() !== 'optional') {
        user = await auth.identify(req)
        if (!user) throw new ApiError(401, 'signin', 'Sign in to use the game analyzer.', { need: 'pro' })
        const g = billing?.aiAccess ? await billing.aiAccess(user) : { allowed: Boolean(user.admin), ent: null }
        if (!g.allowed) throw new ApiError(402, 'upgrade', 'The game analyzer is for members with a Pro or Elite pass.', { need: 'pro', plan: g.ent?.plan || 'free', status: g.ent?.status || null })
        ent = g.ent
      }
      // Each game is analysed once and stored: a stored one (or one another member is writing
      // right now) is served without the AI and without the allowance. Otherwise this member
      // writes it for everyone, as one analysis off their allowance.
      if (kind === 'analyses' && parsed.game) {
        const key = gameKey(parsed.game, parsed.resolvedSportKey)
        const c = await sharedAnalyses.claim(key)
        req.apexShared = { key, token: c.mine || null, stored: c.stored || null, wait: Boolean(c.wait), uid: user?.uid || null }
        if (!c.mine) return next()
      }
      try {
        await chargeChat(req, res, { user, ent, kind, first })
      } catch (e) {
        if (req.apexShared?.token) await sharedAnalyses.release(req.apexShared.key, req.apexShared.token)
        throw e
      }
      next()
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 500
      if (e instanceof ApiError && e.extra?.retryAfter) res.setHeader('Retry-After', String(e.extra.retryAfter))
      res.status(status).set('Cache-Control', 'no-store').json({ error: e.message || 'Error', code: e.code || 'internal', ...(e.extra || {}) })
    }
  }

  /** The hourly limit and the daily allowance, for a call that will reach the AI. */
  async function chargeChat(req, res, { user, ent, kind, first }) {
    if (user) {
      const lim = (user.admin ? adminHourly : chatHourly).take(user.uid)
      if (!lim.ok) throw new ApiError(429, 'slow_down', 'That is a lot of analyses this hour. Take a breather and try again soon.', { retryAfter: lim.retryAfter })
    }
    if (ent) {
      if (kind === 'followups') {
        const v = await thread(user.uid, first, 'use')
        if (v === 'unknown') throw new ApiError(400, 'bad_followup', 'Follow-ups continue an analysis you ran in the last two days. Start a new analysis first.')
        if (v === 'full') throw new ApiError(429, 'thread_full', `That analysis has had its ${followupsPerThread()} follow-ups. Start a new one to keep going.`)
      }
      let u
      try {
        u = await billing.useQuota(user, ent, kind)
      } catch (e) {
        if (kind === 'followups') await thread(user.uid, first, 'undo').catch(() => {})
        throw e
      }
      if (u.limit != null) res.setHeader('X-Apex-Usage', `${u.used}/${u.limit}`)
      req.apexQuota = { kind, user }
      req.apexThread = { uid: user.uid, first, kind }
      if (kind === 'analyses') await thread(user.uid, first, 'start')
    }
  }

  /** A stored analysis for the asker (and their follow-ups start from it), or null. */
  async function storedFor(req, { signal } = {}) {
    const sh = req.apexShared
    let stored = sh.stored
    if (!stored && sh.wait) stored = await sharedAnalyses.waitFor(sh.key, { signal })
    if (stored && sh.uid) await thread(sh.uid, stored.prompt, 'start').catch(() => {})
    return stored
  }
  const NOT_FINISHED = 'This game’s analysis didn’t finish. Try again in a minute; it won’t use your allowance.'
  // a league switched off in /adminn stays off for stored analyses too
  const sportOff = async (req) => {
    const k = req.apexParsed?.resolvedSportKey
    return Boolean(k && (await getDisabledSportKeys()).includes(k))
  }

  /** Keeps a finished shared analysis for everyone (a cut-off or refused one isn't kept). */
  const keepShared = (req) => async ({ prompt, text, model, stop }) => {
    const sh = req.apexShared
    if (!sh?.token || !text?.trim() || stop === 'max_tokens' || stop === 'refusal') return
    await sharedAnalyses.save(sh.key, { prompt, text, model, stop, sport: req.apexParsed?.resolvedSportKey || null })
  }

  /** A call that produced nothing gives its allowance back, and a failed analysis can't be continued. */
  async function refundIfEmpty(req, out) {
    if (out?.produced) return
    if (req.apexQuota) await billing.refundQuota(req.apexQuota.user, req.apexQuota.kind).catch(() => {})
    if (req.apexThread) await thread(req.apexThread.uid, req.apexThread.first, req.apexThread.kind === 'analyses' ? 'drop' : 'undo').catch(() => {})
  }

  app.post('/api/chat/stream', chatGate, async (req, res) => {
    const sh = req.apexShared
    if (sh && !sh.token) {
      if (await sportOff(req)) return res.status(403).json({ error: 'This sport is temporarily unavailable.' })
      if (sh.stored) {
        await storedFor(req)
        return sendStoredAnalysis(res, sh.stored)
      }
      // another member is writing this game's analysis: wait for it, free
      const write = openNdjson(res)
      const gone = new AbortController()
      res.on?.('close', () => gone.abort())
      write({ type: 'start', model: ai.model('chat'), shared: true, waiting: true })
      write({ type: 'activity', phase: 'shared', detail: 'Another member is analysing this game right now. It’s yours the moment it’s done, free.' })
      const keep = setInterval(() => write({ type: 'activity', phase: 'shared', detail: 'Still writing this game’s analysis…' }), 15_000)
      try {
        const stored = await storedFor(req, { signal: gone.signal })
        if (stored) writeStoredAnalysis(write, stored, { start: false })
        else write({ type: 'error', error: NOT_FINISHED })
      } finally {
        clearInterval(keep)
        res.end()
      }
      return
    }
    try {
      const out = await handleChatStream(req, res, ai, sh ? { keepGoing: true, onDone: keepShared(req) } : {})
      await refundIfEmpty(req, out)
    } finally {
      if (sh?.token) await sharedAnalyses.release(sh.key, sh.token)
    }
  })

  async function chatOnce(req, res) {
    const sh = req.apexShared
    if (sh && !sh.token) {
      if (await sportOff(req)) return res.status(403).json({ error: 'This sport is temporarily unavailable.' })
      const stored = await storedFor(req)
      if (!stored) return res.status(503).json({ error: NOT_FINISHED, code: 'not_finished' })
      return res.json({ text: stored.text, messages: [{ role: 'user', content: stored.prompt }, { role: 'assistant', content: stored.text }], model: stored.model, id: null, usage: null, shared: true, at: stored.at })
    }
    try {
      return await chatOnceFresh(req, res)
    } finally {
      if (sh?.token) await sharedAnalyses.release(sh.key, sh.token)
    }
  }

  async function chatOnceFresh(req, res) {
    if (!ai.ready()) {
      await refundIfEmpty(req, null)
      return res.status(503).json({ error: 'Model reads aren’t set up on this server (OPENAI_API_KEY).' })
    }
    const parsed = req.apexParsed || parseChatBody(req)
    if (!parsed.ok) {
      await refundIfEmpty(req, null)
      return res.status(parsed.status).json({ error: parsed.error })
    }
    const disabled = await getDisabledSportKeys()
    if (parsed.resolvedSportKey && disabled.includes(parsed.resolvedSportKey)) {
      await refundIfEmpty(req, null)
      return res.status(403).json({ error: 'This sport is temporarily unavailable.' })
    }
    const { messagesForApi, maxTokens, system } = parsed
    try {
      const out = await ai.complete({ feature: 'chat', system, messages: messagesForApi, maxTokens, webSearch: chatWebSearch() })
      const text = out.text
      await keepShared(req)({ prompt: messagesForApi[0]?.content, text, model: out.model, stop: out.stop ?? null }).catch(() => {})
      await refundIfEmpty(req, { produced: text.trim().length > 0 })
      return res.json({ text, messages: [...messagesForApi, { role: 'assistant', content: text }], model: out.model, id: out.id, usage: out.usage })
    } catch (e) {
      await refundIfEmpty(req, null)
      const status = e?.status >= 400 && e?.status < 600 ? e.status : 502
      return res.status(status).json({ error: scrubKeys(e?.message || String(e)) })
    }
  }
  app.post('/api/chat', chatGate, chatOnce)
  // Older Cloud Functions builds were mounted at the function root.
  app.post('/', chatGate, chatOnce)

  // ---- multi-sport odds endpoints from the original app ----------------------------------------
  // Paid upstream calls come out of their own daily credit pool (APEX_ODDS_ANALYZER_DAILY_CREDITS),
  // separate from the NFL board's, and each address gets a modest request rate.
  // Each caller also gets a share: a few games a day whose odds nobody had opened yet (opened
  // ones are cached for everyone). Signed-in callers count by account, others by address.
  const callerKey = async (req) => {
    if (!req) return null
    if (req.apexOddsCaller !== undefined) return req.apexOddsCaller
    const user = req.headers?.authorization ? await auth.identify(req).catch(() => null) : null
    const ip = crypto.createHash('sha256').update(String(clientIp(req))).digest('base64url').slice(0, 16)
    req.apexOddsCaller = user?.uid ? `u_${user.uid}` : `ip_${ip}`
    return req.apexOddsCaller
  }
  setOddsBudget(async (cost, { req } = {}) => {
    const daily = envInt('APEX_ODDS_ANALYZER_DAILY_CREDITS', 500, { min: 0, max: 1_000_000 })
    const who = await callerKey(req)
    const share = who?.startsWith('u_') ? envInt('APEX_ODDS_NEW_GAMES_PER_USER', 6, { min: 0, max: 1000 }) : envInt('APEX_ODDS_NEW_GAMES_PER_IP', 2, { min: 0, max: 1000 })
    const mine = (n) => (who ? takeOddsCredits(engineStore, n, { pool: `analyzer_${who}`, daily: share }) : { ok: true })
    if (cost < 0) {
      await mine(-1)
      return (await takeOddsCredits(engineStore, cost, { pool: 'analyzer', daily })).ok
    }
    if (!(await mine(1)).ok) return { ok: false, reason: 'caller' }
    if ((await takeOddsCredits(engineStore, cost, { pool: 'analyzer', daily })).ok) return { ok: true }
    await mine(-1)
    return { ok: false, reason: 'pool' }
  })
  const oddsLimit = createLimiter({ burst: 40, perSec: 0.5 })
  app.use('/api/odds', (req, res, next) => {
    const t = oddsLimit.take(clientIp(req))
    if (t.ok) return next()
    res.set('Retry-After', String(t.retryAfter)).set('Cache-Control', 'no-store').status(429).json({ error: 'Too many requests. Slow down a moment.', code: 'rate' })
  })
  const odds = () => oddsKey()
  app.get('/api/odds/events', (req, res) => void handleOddsEventsRequest(req, res, odds()))
  app.get('/api/odds/upcoming', (req, res) => void handleOddsUpcomingRequest(req, res, odds()))
  app.get('/api/odds/mlb-player-props-showcase', (req, res) => void handleMlbPlayerPropsShowcaseRequest(req, res, odds()))
  app.get('/api/odds/mlb-prop-ladder', (req, res) => void handleMlbPropLadderRequest(req, res, odds()))
  app.get('/api/odds/mlb-player-props-board', (req, res) => void handleMlbPlayerPropsBoardRequest(req, res, odds()))

  registerAdminSportsRoutes(app, { getAdminKey: adminKey, getFirestore })

  // Picks pages with a preview card of their own (see src/picks/og.js).
  // The public address for preview cards: APEX_PUBLIC_SITE_URL, else the Hosting domain the
  // request came through when it's one of ours (this project's web.app / firebaseapp.com, or an
  // APEX_ALLOWED_ORIGINS entry), else this project's web.app. A forged header can't point a
  // card at someone else's site.
  function publicSite(req) {
    if (process.env.APEX_PUBLIC_SITE_URL) return process.env.APEX_PUBLIC_SITE_URL.replace(/\/$/, '')
    // Vercel only routes a host here if it's one of this project's domains
    if (process.env.VERCEL) {
      const h = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase()
      if (/^[a-z0-9.-]+(:\d+)?$/.test(h)) return `https://${h}`
      if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    }
    const project = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || ''
    const known = new Set(String(process.env.APEX_ALLOWED_ORIGINS || '').split(',').map((o) => o.trim().replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase()).filter(Boolean))
    if (project) {
      known.add(`${project}.web.app`)
      known.add(`${project}.firebaseapp.com`)
    }
    const host = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase()
    if (host && known.has(host)) return `https://${host}`
    return project ? `https://${project}.web.app` : ''
  }
  // Without a bundled copy (a functions-only deploy that skipped the build), borrow the live
  // site's index.html from Hosting, which serves it as a plain file.
  let remoteIndex = { at: 0, html: null }
  async function siteIndex(req) {
    const local = indexHtml()
    if (local) return local
    if (remoteIndex.html && Date.now() - remoteIndex.at < 10 * 60_000) return remoteIndex.html
    const site = publicSite(req)
    if (!site) return null
    try {
      const r = await fetch(`${site}/index.html`, { signal: AbortSignal.timeout(5000) })
      const html = r.ok ? await r.text() : null
      if (html && /<html/i.test(html)) remoteIndex = { at: Date.now(), html }
    } catch {
      /* keep whatever we had */
    }
    return remoteIndex.html
  }
  const previewLimit = createLimiter({ burst: 60, perSec: 2 })
  app.get('/u/:handle', async (req, res, next) => {
    const html = await siteIndex(req)
    // no copy of the site to hand out: send the browser to the app, which opens the page itself
    if (!html) {
      const h = String(req.params.handle || '').toLowerCase()
      return /^[a-z0-9_]{3,20}$/.test(h) ? res.redirect(302, `/?to=${encodeURIComponent(`/u/${h}`)}`) : next()
    }
    let out = html
    // past the limit the page still loads, just without its own card (no database reads)
    if (previewLimit.take(clientIp(req)).ok) {
      try {
        const view = await picks.page(req.params.handle)
        const site = publicSite(req)
        if (site) out = renderUserHead(html, view, site)
      } catch {
        /* unknown handle: the app shows its own not-found */
      }
    }
    res.set('Cache-Control', 'public, max-age=60, s-maxage=300').type('html').send(out)
  })

  // whether a key is set, never the key
  const isSet = (get) => {
    try {
      return get() || ''
    } catch {
      return ''
    }
  }
  app.get('/api/health', (req, res) => {
    const s = engine.status()
    const cfg = billingConfig()
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      // the address rate limits see for you: after deploying it should be your own public IP,
      // through the site and through the function URL alike (see APEX_TRUSTED_PROXIES)
      you: clientIp(req),
      database: process.env.APEX_EPHEMERAL !== '1',
      engine: { mode: s.mode, week: s.week, games: s.games, live: s.live, props: s.props, logs: s.logs, at: s.at },
      sports: Object.keys(engines),
      billing: { paywall: cfg.paywall, network: cfg.network, treasury: Boolean(cfg.treasury), docs: billing.docsKind },
      auth: authMode(),
      ai: ai.ready(),
      aiProvider: ai.provider(),
      odds: { keys: splitKeys(isSet(oddsKey)).length, leagues: oddsLeagues() },
    })
  })

  app.use('/api', (req, res) => res.status(404).set('Cache-Control', 'no-store').json({ error: 'Not found', code: 'not_found' }))
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad JSON body.', code: 'bad_json' })
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.', code: 'too_large' })
    log.error('unhandled', { path: req.path, err: errText(err) })
    if (!res.headersSent) res.status(500).json({ error: 'Something went wrong on our side.', code: 'internal' })
  })

  if (engineMode === 'daemon') {
    const t = setInterval(() => picks.maybeGrade(), 3 * 60_000)
    t.unref?.()
  }
  return { app, engine, engines, billing, picks, hub, access, metrics, credits }
}
