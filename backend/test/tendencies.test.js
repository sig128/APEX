// The usage and coaching layer (nflverse): the CSV reader, what's built from a season's files
// (shares, snaps, how each offense plays, the red zone), what it says about a prop, and how the
// best-props page and the parlay builder use it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCsv, createCsvReader } from '../src/nfl/tendencies/csv.js'
import { FILES } from '../src/nfl/tendencies/source.js'
import { buildTendencies, espnTeam } from '../src/nfl/tendencies/build.js'
import { tendencyRead } from '../src/nfl/tendencies/read.js'
import { createTendencies } from '../src/nfl/tendencies/index.js'
import { supportOf } from '../src/nfl/analytics/builder.js'
import { createBilling } from '../src/billing/service.js'
import { createStoreDocs } from '../src/billing/docs.js'
import { createStore } from '../src/lib/store.js'
import { createApexApp } from '../app.js'
import { fixtureHttp } from './helpers.js'
import { fakeChain, clock, testAuth, USERS, bearer, serve } from './support.js'

const SEASON = 2026
/** A row in a file's column order, from an object (blank where it isn't given). */
const rowOf = (name, o) => FILES[name].cols.map((c) => (o[c] == null ? '' : String(o[c])))

// two offenses over six weeks: Dallas throws more than expected and leans on its WR1 more each
// week; Minnesota's lead back is losing his job (carries and snaps falling)
const PICKENS = '4426354' // George Pickens, DAL (an ESPN id in the recorded week)
const JONES = '3042519' // Aaron Jones Sr., MIN
function season() {
  const players = [
    rowOf('players', { gsis_id: 'G-PICK', espn_id: PICKENS, pfr_id: 'PickGe00', display_name: 'George Pickens', position: 'WR', latest_team: 'DAL', last_season: SEASON }),
    rowOf('players', { gsis_id: 'G-AJ', espn_id: JONES, pfr_id: 'JoneAa00', display_name: 'Aaron Jones Sr.', position: 'RB', latest_team: 'MIN', last_season: SEASON }),
    // retired long ago: not mapped
    rowOf('players', { gsis_id: 'G-OLD', espn_id: '1', pfr_id: 'Old00', display_name: 'Old Timer', position: 'WR', latest_team: 'DAL', last_season: 2009 }),
  ]
  const teamWeeks = []
  const playerWeeks = []
  const snaps = []
  const pbp = []
  const tgts = [7, 7, 8, 10, 11, 12]
  const car = [18, 17, 16, 8, 6, 5]
  const snapPct = [0.7, 0.68, 0.66, 0.4, 0.35, 0.3]
  for (let w = 1; w <= 6; w++) {
    const g1 = `2026_0${w}_DAL_X${w}`
    const g2 = `2026_0${w}_MIN_Y${w}`
    teamWeeks.push(rowOf('teamWeeks', { season: SEASON, week: w, team: 'DAL', season_type: 'REG', game_id: g1, opponent_team: `X${w}`, attempts: 36, completions: 24, passing_yards: 260, sacks_suffered: 2, carries: 24, rushing_yards: 100, targets: 35, receiving_air_yards: 300 }))
    teamWeeks.push(rowOf('teamWeeks', { season: SEASON, week: w, team: 'MIN', season_type: 'REG', game_id: g2, opponent_team: `Y${w}`, attempts: 32, completions: 21, passing_yards: 230, sacks_suffered: 2, carries: 28, rushing_yards: 120, targets: 31, receiving_air_yards: 260 }))
    // a Rams game under nflverse's "LA"
    if (w === 1) teamWeeks.push(rowOf('teamWeeks', { season: SEASON, week: 1, team: 'LA', season_type: 'REG', game_id: '2026_01_LA_Z', opponent_team: 'Z', attempts: 30, carries: 25, targets: 29 }))
    playerWeeks.push(rowOf('playerWeeks', { player_id: 'G-PICK', player_display_name: 'George Pickens', position: 'WR', season: SEASON, week: w, season_type: 'REG', game_id: g1, team: 'DAL', opponent_team: `X${w}`, targets: tgts[w - 1], receptions: Math.round(tgts[w - 1] * 0.65), receiving_yards: tgts[w - 1] * 9, receiving_air_yards: tgts[w - 1] * 11, wopr: 0.6 }))
    playerWeeks.push(rowOf('playerWeeks', { player_id: 'G-AJ', player_display_name: 'Aaron Jones Sr.', position: 'RB', season: SEASON, week: w, season_type: 'REG', game_id: g2, team: 'MIN', opponent_team: `Y${w}`, carries: car[w - 1], rushing_yards: car[w - 1] * 4.4, targets: 2, receptions: 2, receiving_yards: 12 }))
    // a preseason game never counts
    if (w === 1) playerWeeks.push(rowOf('playerWeeks', { player_id: 'G-PICK', position: 'WR', season: SEASON, week: 1, season_type: 'PRE', game_id: 'P1', team: 'DAL', targets: 30 }))
    snaps.push(rowOf('snaps', { game_id: g1, season: SEASON, game_type: 'REG', week: w, player: 'George Pickens', pfr_player_id: 'PickGe00', position: 'WR', team: 'DAL', offense_snaps: 60, offense_pct: 0.9 }))
    snaps.push(rowOf('snaps', { game_id: g2, season: SEASON, game_type: 'REG', week: w, player: 'Aaron Jones Sr.', pfr_player_id: 'JoneAa00', position: 'RB', team: 'MIN', offense_snaps: 40, offense_pct: snapPct[w - 1] }))
    // play by play: Dallas throws 6 points over expected; one red-zone target to Pickens a game
    for (let k = 0; k < 10; k++) {
      const pass = k < 6
      pbp.push(rowOf('pbp', { game_id: g1, play_id: k + 1, season_type: 'REG', week: w, posteam: 'DAL', defteam: `X${w}`, home_team: 'DAL', away_team: `X${w}`, home_coach: 'Brian Schottenheimer', away_coach: 'Someone', play_type: pass ? 'pass' : 'run', pass: pass ? 1 : 0, rush: pass ? 0 : 1, down: 1, yardline_100: k === 0 ? 12 : 60, qtr: 1, half_seconds_remaining: 1500 - k * 30, game_seconds_remaining: 3300 - k * 30, drive: 1, wp: 0.5, pass_oe: 6, receiver_player_id: pass ? (k === 0 ? 'G-PICK' : 'G-OTHER') : 'NA', rusher_player_id: pass ? 'NA' : 'G-RB' }))
      pbp.push(rowOf('pbp', { game_id: g2, play_id: k + 1, season_type: 'REG', week: w, posteam: 'MIN', defteam: `Y${w}`, home_team: `Y${w}`, away_team: 'MIN', home_coach: 'Someone', away_coach: 'Kevin O’Connell', play_type: pass ? 'pass' : 'run', pass: pass ? 1 : 0, rush: pass ? 0 : 1, down: 2, yardline_100: 50, qtr: 2, half_seconds_remaining: 900 - k * 30, game_seconds_remaining: 2700 - k * 30, drive: 2, wp: 0.45, pass_oe: -1, receiver_player_id: 'NA', rusher_player_id: pass ? 'NA' : 'G-AJ' }))
    }
  }
  return { players, teamWeeks, playerWeeks, snaps, pbp }
}

test('the CSV reader: quoted commas and quotes, Windows line ends, rows split across chunks', () => {
  const text = 'a,b,c\r\n1,"x, ""y""",3\r\n4,5,6\n'
  assert.deepEqual(parseCsv(text, ['c', 'b', 'zz']), [
    ['3', 'x, "y"', null],
    ['6', '5', null],
  ])
  // the same, fed a few characters at a time (a download arrives in pieces)
  for (const size of [1, 2, 3, 5, 7]) {
    const rows = []
    const r = createCsvReader(['b', 'c'], (v) => rows.push(v))
    for (let i = 0; i < text.length; i += size) r.push(text.slice(i, i + size))
    r.end()
    assert.deepEqual(rows, [
      ['x, "y"', '3'],
      ['5', '6'],
    ], `chunks of ${size}`)
  }
  // a last line with no line end still counts; a byte-order mark doesn't break the header
  assert.deepEqual(parseCsv('﻿k,v\nq,1', ['v']), [['1']])
})

test('built from a season: shares lately and on the season, snaps, how the offense plays, the red zone', () => {
  const T = buildTendencies(season(), { season: SEASON, now: 1 })
  assert.equal(T.through, 6)
  assert.equal(espnTeam('LA'), 'LAR')
  assert.ok(T.teams.LAR, 'nflverse’s LA is ESPN’s LAR')
  const p = T.players[PICKENS]
  assert.equal(p.team, 'DAL')
  assert.equal(p.games, 6, 'the preseason game is left out')
  assert.equal(p.tgtShare, Math.round((55 / 210) * 1000) / 1000)
  assert.equal(p.tgtShareL4, Math.round((41 / 140) * 1000) / 1000)
  assert.ok(p.tgtShareL4 > p.tgtShare)
  assert.equal(p.rzTgtShare, 1, 'every red-zone target was his')
  assert.equal(p.snap, 0.9)
  const j = T.players[JONES]
  assert.ok(j.carShareL4 < j.carShare)
  assert.equal(j.snapL3, 0.35)
  assert.ok(!T.players['1'], 'a player out of the league isn’t mapped')
  const dal = T.teams.DAL
  assert.equal(dal.coach, 'Brian Schottenheimer')
  assert.equal(dal.proe, 6)
  assert.equal(dal.passRate, 0.6)
  assert.equal(dal.playsPg, 10)
  assert.equal(dal.tgtPg, 35)
  assert.equal(dal.ranks.proe, 1)
  assert.equal(T.teams.MIN.coach, 'Kevin O’Connell', 'the coach of the side with the ball')
  assert.ok(JSON.stringify(T).length < 50_000)
})

test('what the usage says about a prop: agree, against, or nothing to say', () => {
  const T = buildTendencies(season(), { season: SEASON, now: 1 })
  const nick = (a) => ({ DAL: 'Cowboys', MIN: 'Vikings', PHI: 'Eagles', IND: 'Colts' })[a] || null
  const over = tendencyRead({ kind: 'player', playerId: PICKENS, teamAbbr: 'DAL', oppAbbr: 'PHI', market: 'recYds', line: 62.5, side: 'o', sd: 30 }, T, { nick })
  assert.equal(over.v, 'agree')
  assert.ok(over.p > 0.57 && over.proj > 62.5, JSON.stringify(over))
  assert.match(over.notes[0].text, /^His usage projects \d+(\.\d)? receiving yards on about \d+(\.\d)? targets, against a line of 62\.5\.$/)
  assert.ok(over.notes.some((n) => n.tone === 'for' && /of the Cowboys’ targets over his last 4 games/.test(n.text)))
  assert.ok(over.notes.some((n) => /Brian Schottenheimer’s Cowboys throw 6% more than the down, distance and score call for \(the most pass-heavy offense\)\./.test(n.text)))
  // the other side of the same numbers
  const under = tendencyRead({ kind: 'player', playerId: PICKENS, teamAbbr: 'DAL', oppAbbr: 'PHI', market: 'recYds', line: 62.5, side: 'u', sd: 30 }, T, { nick })
  assert.equal(under.v, 'against')
  assert.ok(under.notes.some((n) => n.tone === 'against' && /targets/.test(n.text)))
  // a back losing his job: his over is against the usage, with why
  const jones = tendencyRead({ kind: 'player', playerId: JONES, teamAbbr: 'MIN', oppAbbr: 'IND', market: 'rushYds', line: 58.5, side: 'o', sd: 25 }, T, { nick })
  assert.equal(jones.v, 'against')
  assert.ok(jones.notes.some((n) => n.tone === 'against' && /On the field for 35% of snaps over the last 3, down from \d+%\./.test(n.text)))
  assert.ok(jones.notes.some((n) => n.tone === 'against' && /of the Vikings’ carries lately/.test(n.text)))
  // touchdowns read off the red zone
  const td = tendencyRead({ kind: 'player', playerId: PICKENS, teamAbbr: 'DAL', oppAbbr: 'PHI', market: 'anyTd', line: 0.5, side: 'o' }, T, { nick })
  assert.equal(td.v, 'agree')
  assert.ok(td.notes.some((n) => /100% of the Cowboys’ red-zone targets/.test(n.text)))
  // nothing to say: another market, a team prop, a player nflverse doesn't have, a new team
  assert.equal(tendencyRead({ kind: 'player', playerId: PICKENS, teamAbbr: 'DAL', oppAbbr: 'PHI', market: 'longRec', line: 20.5, side: 'o' }, T), null)
  assert.equal(tendencyRead({ kind: 'team', teamId: '6', market: 'teamPts', line: 24.5, side: 'o' }, T), null)
  assert.equal(tendencyRead({ kind: 'player', playerId: '999', teamAbbr: 'DAL', market: 'recYds', line: 40.5, side: 'o' }, T), null)
  assert.equal(tendencyRead({ kind: 'player', playerId: PICKENS, teamAbbr: 'NYG', oppAbbr: 'PHI', market: 'recYds', line: 62.5, side: 'o' }, T), null, 'traded: his shares were another offense’s')
})

test('the builder weighs the usage: backing adds to a leg’s support, a read against it costs', () => {
  const base = { prob: 0.62, probModel: 0.66, sample: 14, role: 0.9, fit: 1, side: 'o', read: { lean: 'for' }, recent: [], windows: [] }
  const none = supportOf(base)
  const agree = supportOf({ ...base, tend: { v: 'agree' } })
  const neutral = supportOf({ ...base, tend: { v: 'neutral' } })
  const against = supportOf({ ...base, tend: { v: 'against' } })
  assert.ok(agree > neutral && neutral > against, `${agree} ${neutral} ${against}`)
  assert.ok(agree > none && against < none)
})

test('the layer keeps its last build: built twice a day, saved, picked up by a fresh instance', async () => {
  let loads = 0
  let t = 1_000_000
  const store = createStore({ driver: 'memory' })
  const source = { load: async () => (loads++, season()) }
  const a = createTendencies({ source, store, now: () => t })
  assert.equal(a.due(SEASON), true)
  await a.refresh(SEASON)
  assert.equal(loads, 1)
  assert.equal(a.due(SEASON), false)
  t += 13 * 3_600_000
  assert.equal(a.due(SEASON), true, 'twelve hours on, built again')
  // a new instance starts from the saved build, not a download
  const b = createTendencies({ source, store, now: () => t })
  await b.restore(SEASON)
  assert.equal(b.get().through, 6)
  assert.equal(loads, 1)
  // a failed download keeps what it had, and waits an hour before trying again
  const c = createTendencies({ source: { load: async () => Promise.reject(new Error('down')) }, store, now: () => t })
  await c.restore(SEASON)
  await assert.rejects(c.refresh(SEASON + 1), /down/)
  assert.equal(c.get().through, 6)
  assert.equal(c.due(SEASON + 1), false)
  t += 61 * 60_000
  assert.equal(c.due(SEASON + 1), true)
})

test('the best props page: members only, the board’s top with its detail, and the usage beside it', async () => {
  const now = clock()
  const docs = createStoreDocs(createStore({ driver: 'memory' }))
  const billing = createBilling({ docs, chainFor: () => fakeChain(), now })
  await docs.set('subscriptions', 'u_pro', { plan: 'pro', paidUntil: now() + 20 * 86_400_000, source: 'usdc', updatedAt: now() })
  const { http } = fixtureHttp()
  const made = createApexApp({ engineMode: 'lazy', http, store: createStore({ driver: 'memory' }), auth: testAuth(USERS), billing, oddsKey: () => null, nflverse: { load: async () => season() }, now })
  const api = await serve(made.app)
  try {
    await api.get('/api/nfl/home')
    const e = made.engines.nfl
    for (let i = 0; i < 20 && !e.readiness().ready; i++) await e.warmLogs(5000)
    await e.runTask('tendencies')
    assert.equal(e.status().tendencies.through, 6)

    assert.equal((await api.get('/api/nfl/best')).status, 401)
    assert.equal((await api.get('/api/nfl/best', { headers: bearer('u_free') })).status, 402)
    const r = await api.get('/api/nfl/best?limit=60', { headers: bearer('u_pro') })
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200))
    assert.match(r.headers.get('cache-control'), /^private/)
    const b = r.body
    assert.equal(b.layers.usage.source, 'nflverse')
    assert.ok(b.props.length >= 20 && b.total >= b.props.length)
    assert.ok(new Set(b.props.map((p) => p.playerId)).size === b.props.length, 'one prop per player')
    const ranks = b.props.map((p) => p.rank)
    assert.deepEqual(ranks, [...ranks].sort((x, y) => y - x), 'the board’s ranking')
    const top = b.props[0]
    assert.ok(top.windows.length && top.recent.length <= 10 && top.recent.length > 0 && top.label && top.prob)
    assert.ok(b.markets.length > 3 && b.markets[0].n >= b.markets[1].n)
    // the usage read rides along where nflverse knows the player
    const pk = (await api.get(`/api/nfl/best?limit=60&market=recYds`, { headers: bearer('u_pro') })).body.props.find((p) => p.playerId === PICKENS)
    assert.ok(pk, 'Pickens has a receiving-yards prop in the recorded week')
    assert.ok(['agree', 'neutral', 'against'].includes(pk.usage.v))
    assert.ok(pk.usage.notes.length >= 2 && pk.usage.notes.every((n) => n.text && n.tone))
    assert.ok(pk.tend && pk.tend.v === pk.usage.v, 'the card carries the verdict too')
    // filters
    const rush = await api.get('/api/nfl/best?market=rushYds', { headers: bearer('u_pro') })
    assert.ok(rush.body.props.every((p) => p.market === 'rushYds'))
    const unders = await api.get('/api/nfl/best?side=u', { headers: bearer('u_pro') })
    assert.ok(unders.body.props.every((p) => p.side === 'u'))
    // both layers first: whatever the usage backs moves up
    const agree = (await api.get('/api/nfl/best?sort=agree&limit=60', { headers: bearer('u_pro') })).body
    assert.equal(agree.sort, 'agree')
    // the free board and prop page don't carry the usage; members ask for it per prop
    const home = (await api.get('/api/nfl/home')).body
    assert.ok(home.tabs.apex.every((c) => !('tend' in c)), 'not on the free board')
    const free = (await api.get(`/api/nfl/props/${encodeURIComponent(pk.id)}`)).body
    assert.ok(free.prop && !('tend' in free.prop), 'not on the free prop page')
    assert.equal((await api.get(`/api/nfl/props/${encodeURIComponent(pk.id)}/usage`, { headers: bearer('u_free') })).status, 402)
    const mine = await api.get(`/api/nfl/props/${encodeURIComponent(pk.id)}/usage`, { headers: bearer('u_pro') })
    assert.equal(mine.status, 200)
    assert.equal(mine.body.usage.v, pk.usage.v)
    assert.equal(mine.body.layer.through, 6)
    assert.equal((await api.get('/api/nfl/props/9999.recYds.o.40.5/usage', { headers: bearer('u_pro') })).status, 404)
    // a safe parlay leaves out legs the usage is against, and says how many backed it
    const safe = await api.post('/api/nfl/build', { risk: 'safe', legs: 2, runKey: 'build-tend-01' }, { headers: bearer('u_pro') })
    assert.equal(safe.status, 200)
    assert.ok(Number.isInteger(safe.body.funnel.usage) && Number.isInteger(safe.body.funnel.agree))
    assert.ok(safe.body.builds[0].legs.every((l) => l.tend?.v !== 'against'))
  } finally {
    await api.close()
    for (const x of Object.values(made.engines)) x.stop()
  }
})
