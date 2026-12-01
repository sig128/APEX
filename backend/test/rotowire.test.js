// RotoWire: reading its feeds (in the shapes rotowire.readme.io documents), matching its players,
// teams and games to ours, and what the board does with them: statuses and game-day inactives on
// the injury report, practice weeks, weather and RotoWire's projections in the read and the
// model, the builder's screens, the news, and the admin page's key. The key never shows up in a
// reply or a log line.
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseInjuries, parsePractice, parseInactives, parseWeather, parseNews, parseProjections, normalStatus, normalPractice, windMph, flatStats, statsToMarkets } from '../src/rotowire/parse.js'
import { teamIndex, playerIndex, findGame } from '../src/rotowire/match.js'
import { mergeInjuries, buildOverlay } from '../src/rotowire/apply.js'
import { createRotowire } from '../src/rotowire/index.js'
import { weatherRead, weatherEffect, weatherNote } from '../src/nfl/analytics/weather.js'
import { createEngine } from '../src/nfl/engine.js'
import { createStore } from '../src/lib/store.js'
import { createApexApp } from '../app.js'
import { fixtureHttp } from './helpers.js'
import { clock, loadAll, withEnv, serve } from './support.js'

const KEY = 'rw-test-key-0123456789abcdef'
// the recorded slate (week 7, 2026)
const DAL_PHI = '401873009' // Monday night, outdoors in Philadelphia
const KC_SEA = '401873022'
const DAK = '2577417'
const LAMB = '4241389'
const PICKENS = '4426354'
const FERGUSON = '4242355'
const AUBREY = '3953687'
const BARKLEY = '3929630' // questionable on ESPN's report
const WALKER = '4567048' // Kenneth Walker III, KC

const team = (code) => ({ Id: `t-${code}`, Code: code })
const who = (first, last, pos, code, id) => ({ FirstName: first, LastName: last, Position: pos, Team: team(code), Id: id })

/** RotoWire's replies for the recorded week, as its docs describe them. */
function replies() {
  return {
    '/Football/NFL/Injuries.php': {
      Players: [
        { ...who('CeeDee', 'Lamb', 'WR', 'DAL', 'rw-lamb'), Injury: { Status: 'OUT', Type: 'Hamstring', Location: 'Leg', Detail: 'Strain', Side: 'Left', ReturnDate: '2026-11-02' } },
        { ...who('Nobody', 'Known', 'WR', 'DAL', 'rw-x'), Injury: { Status: 'QUESTIONABLE', Type: 'Ankle' } },
      ],
    },
    '/Football/NFL/PracticeReport.php': {
      Date: '2026-10-23',
      Season: 2026,
      Week: 7,
      Players: [{ ...who('George', 'Pickens', 'WR', 'DAL', 'rw-pick'), Status: 'DNP' }, { ...who('Jake', 'Ferguson', 'TE', 'DAL', 'rw-ferg'), Status: 'Full' }],
    },
    '/Football/NFL/Inactives.php': {
      Week: 7,
      Season: 2026,
      Games: [
        { Id: 'g1', DateTime: '2026-10-26T00:20:00Z', Teams: [{ IsHome: 0, Id: 't-KC', Code: 'KC', Players: [{ IsActive: 0, FirstName: 'Kenneth', LastName: 'Walker', Position: 'RB', Id: 'rw-walker' }] }, { IsHome: 1, Id: 't-SEA', Code: 'SEA', Players: [] }] },
        { Id: 'g2', DateTime: '2026-10-27T00:15:00Z', Teams: [{ IsHome: 0, Id: 't-DAL', Code: 'DAL', Players: [] }, { IsHome: 1, Id: 't-PHI', Code: 'PHI', Players: [{ IsActive: 1, FirstName: 'Saquon', LastName: 'Barkley', Position: 'RB', Id: 'rw-saquon' }] }] },
        // last week's game between other teams: never matched
        { Id: 'g0', DateTime: '2026-10-19T17:00:00Z', Teams: [{ IsHome: 0, Code: 'DAL', Players: [{ IsActive: 0, FirstName: 'Dak', LastName: 'Prescott', Position: 'QB', Id: 'rw-dak' }] }, { IsHome: 1, Code: 'WAS', Players: [] }] },
      ],
    },
    '/Football/NFL/Weather.php': {
      Week: 7,
      Season: 2026,
      Games: [
        { Id: 'g2', DateTime: '2026-10-27T00:15:00Z', Weather: { TempLow: '48', TempHigh: '55', Condition: 'Windy', Wind: '23 mph NW', Precipitation: '20', Dome: 0 }, Teams: [{ IsHome: 0, Id: 't-DAL', Code: 'DAL' }, { IsHome: 1, Id: 't-PHI', Code: 'PHI' }] },
        { Id: 'g3', DateTime: '2026-10-25T20:25:00Z', Weather: { TempLow: '70', TempHigh: '72', Condition: 'Clear', Wind: '0 mph', Precipitation: '0', Dome: 1 }, Teams: [{ IsHome: 0, Code: 'GB' }, { IsHome: 1, Code: 'DET' }] },
        { Id: 'g4', DateTime: '2026-10-25T17:00:00Z', Weather: null, Teams: [{ IsHome: 0, Code: 'MIA' }, { IsHome: 1, Code: 'NYJ' }] },
      ],
    },
    '/Football/NFL/WeeklyProjections.php': {
      Week: 7,
      Season: 2026,
      Players: [
        { ...who('George', 'Pickens', 'WR', 'DAL', 'rw-pick'), Receiving: { Targets: 9, Receptions: 6.1, Yards: 95.2, Touchdowns: 0.5 }, Rushing: { Attempts: 0, Yards: 0, Touchdowns: 0 } },
        { ...who('Dak', 'Prescott', 'QB', 'DAL', 'rw-dak'), Passing: { Attempts: 34, Completions: 22.5, Yards: 240, Touchdowns: 1.6, Interceptions: 0.7 }, Rushing: { Attempts: 3, Yards: 12, Touchdowns: 0.1 } },
        { ...who('Jake', 'Ferguson', 'TE', 'DAL', 'rw-ferg'), Receiving: { Receptions: 4, Yards: 38, Touchdowns: 0.55 } },
      ],
    },
    '/Football/NFL/News/Updates.php': {
      League: 'NFL',
      Date: '2026-10-24',
      Updates: [
        { Id: 'n1', DateTime: '2026-10-24T20:10:00-04:00', Priority: '4', Headline: 'Pickens misses Friday practice', Notes: 'Pickens (ankle) did not practice Friday.', Analysis: 'His status for Monday is in question.', Injury: { Status: 'QUESTIONABLE' }, Player: { FirstName: 'George', LastName: 'Pickens', Position: 'WR', Id: 'rw-pick' }, Team: team('DAL') },
        { Id: 'n2', DateTime: '2026-10-24T18:00:00-04:00', Priority: '2', Headline: 'Lamb ruled out', Notes: 'Lamb was ruled out Friday.', Analysis: 'Pickens should see more targets.', Player: { FirstName: 'CeeDee', LastName: 'Lamb', Position: 'WR', Id: 'rw-lamb' }, Team: team('DAL') },
      ],
    },
  }
}

/** A stand-in for the app's http client: answers RotoWire's paths, refuses a wrong key, records every call (path only). */
function fakeApi(table = replies()) {
  const calls = []
  return {
    calls,
    table,
    async getJson(url) {
      const u = new URL(url)
      calls.push({ path: u.pathname, q: Object.fromEntries([...u.searchParams].filter(([k]) => k !== 'key')) })
      if (u.searchParams.get('key') !== KEY) throw Object.assign(new Error('HTTP 401'), { status: 401, url })
      const r = table[u.pathname]
      if (r === undefined) throw Object.assign(new Error('HTTP 404'), { status: 404, url })
      if (r?.status) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status, url })
      return typeof r === 'function' ? r(u) : r
    },
  }
}

// ---- reading the feeds ------------------------------------------------------------------------

test('statuses, practice words, wind and stats read the way the board uses them', () => {
  assert.equal(normalStatus('OUT'), 'Out')
  assert.equal(normalStatus('Out For Season'), 'Out')
  assert.equal(normalStatus('IR'), 'Injured Reserve')
  assert.equal(normalStatus('GTD'), 'Questionable')
  assert.equal(normalStatus('Day-To-Day'), 'Day-To-Day')
  assert.equal(normalStatus('DOUBTFUL'), 'Doubtful')
  assert.equal(normalStatus(''), null)
  assert.equal(normalPractice('Did Not Participate'), 'DNP')
  assert.equal(normalPractice('Limited Participation'), 'Limited')
  assert.equal(normalPractice('FP'), 'Full')
  assert.equal(windMph('23 mph NW'), 23)
  assert.equal(windMph('NW 10-15 mph'), 15)
  assert.equal(windMph('Calm'), 0)
  assert.equal(windMph(null), null)
  const flat = flatStats({ Passing: { Yards: '251.5', Attempts: 33 }, Team: { Id: 1 }, Receiving: { Receptions: 1 } })
  assert.deepEqual(flat, { passingyards: 251.5, passingattempts: 33, receivingreceptions: 1 })
  const m = statsToMarkets(flatStats({ Rushing: { Attempts: 15, Yards: 70, Touchdowns: 0.4 }, Receiving: { Receptions: 3, Yards: 22, Touchdowns: 0.15 } }))
  assert.equal(m.rushYds, 70)
  assert.equal(m.rushAtt, 15)
  assert.equal(m.rec, 3)
  assert.equal(m.rushRecYds, 92)
  assert.ok(Math.abs(m.anyTd - 0.55) < 1e-9)
  // flat field names work too
  assert.equal(statsToMarkets({ passingyards: 230, rushingyards: 10, passingattempts: 30 }).passRushYds, 240)
  assert.equal(statsToMarkets({ fieldgoalsmade: 2, extrapointsmade: 3 }).kickPts, 9)
})

test('each feed reads into a small shape, and a reply in a new shape reads as empty, not an error', () => {
  const R = replies()
  const inj = parseInjuries(R['/Football/NFL/Injuries.php'])
  assert.equal(inj.length, 2)
  assert.deepEqual([inj[0].first, inj[0].last, inj[0].team, inj[0].status, inj[0].type, inj[0].side], ['CeeDee', 'Lamb', 'DAL', 'OUT', 'Hamstring', 'Left'])
  const pr = parsePractice(R['/Football/NFL/PracticeReport.php'])
  assert.equal(pr.date, '2026-10-23')
  assert.deepEqual(pr.players.map((p) => p.status), ['DNP', 'Full'])
  const ina = parseInactives(R['/Football/NFL/Inactives.php'])
  assert.equal(ina.games.length, 3)
  assert.deepEqual([ina.games[0].away, ina.games[0].home, ina.games[0].teams[0].players[0].active], ['KC', 'SEA', false])
  const wx = parseWeather(R['/Football/NFL/Weather.php'])
  assert.deepEqual([wx.games[0].weather.wind, wx.games[0].weather.precip, wx.games[0].weather.dome, wx.games[1].weather.dome, wx.games[2].weather], [23, 20, false, true, null])
  const news = parseNews(R['/Football/NFL/News/Updates.php'])
  assert.deepEqual([news[0].id, news[0].headline, news[0].team, news[0].injury], ['n1', 'Pickens misses Friday practice', 'DAL', 'QUESTIONABLE'])
  const proj = parseProjections(R['/Football/NFL/WeeklyProjections.php'])
  assert.equal(proj.players.length, 3)
  assert.equal(proj.players[0].markets.recYds, 95.2)
  assert.equal(proj.players[1].markets.passYds, 240)
  assert.ok(proj.fields.includes('receivingyards'))
  // something else entirely
  for (const f of [parseInjuries, parseNews]) assert.deepEqual(f({ Hello: 1 }), [])
  assert.deepEqual(parseWeather('nope').games, [])
})

test('teams by code (RotoWire’s spellings too), players by name, team and position, games by teams and date', () => {
  const t = teamIndex([{ id: '30', abbr: 'JAX' }, { id: '28', abbr: 'WSH' }, { id: '14', abbr: 'LAR' }], 'nfl')
  assert.equal(t.resolve('JAC'), '30')
  assert.equal(t.resolve('was'), '28')
  assert.equal(t.resolve('LA'), '14')
  assert.equal(t.resolve('XYZ'), null)
  const players = [
    { id: '1', name: 'Kenneth Walker III', teamId: '12', pos: 'RB' },
    { id: '2', name: 'Gabriel Davis', teamId: '2', pos: 'WR' },
    { id: '3', name: 'Josh Allen', teamId: '2', pos: 'QB' },
    { id: '4', name: 'Josh Allen', teamId: '30', pos: 'LB' },
    { id: '5', name: 'DJ Moore', teamId: '3', pos: 'WR' },
    { id: '6', name: 'Marvin Harrison Jr.', teamId: '22', pos: 'WR' },
  ]
  const p = playerIndex(players)
  assert.equal(p.find({ first: 'Kenneth', last: 'Walker', teamId: '12', pos: 'RB' })?.id, '1', 'a suffix left off')
  assert.equal(p.find({ first: 'Gabe', last: 'Davis', teamId: '2', pos: 'WR' })?.id, '2', 'the name he goes by')
  assert.equal(p.find({ first: 'Josh', last: 'Allen', teamId: '30', pos: 'LB' })?.id, '4', 'two of the same name: his team')
  assert.equal(p.find({ first: 'Josh', last: 'Allen', teamId: null, pos: 'QB' })?.id, '3', 'or his position')
  assert.equal(p.find({ first: 'D.J.', last: 'Moore', teamId: '3', pos: 'WR' })?.id, '5', 'initials')
  assert.equal(p.find({ first: 'Marvin', last: 'Harrison', teamId: '22', pos: 'WR' })?.id, '6')
  assert.equal(p.find({ first: 'Nobody', last: 'Known', teamId: '2', pos: 'WR' }), null)
  assert.equal(p.find({ first: 'Kenneth', last: 'Walker', teamId: '5', pos: 'QB' }), null, 'a namesake at another position on another team')
  const games = [
    { id: 'a', home: { id: '21' }, away: { id: '6' }, date: '2026-10-27T00:15Z' },
    { id: 'b', home: { id: '6' }, away: { id: '21' }, date: '2026-12-14T21:25Z' },
  ]
  assert.equal(findGame(games, { home: '21', away: '6', at: '2026-10-27T00:15:00Z' })?.id, 'a')
  assert.equal(findGame(games, { home: '6', away: '21', at: '2026-12-14T21:00:00Z' })?.id, 'b')
  assert.equal(findGame(games, { home: '21', away: '6', at: '2026-11-10T00:15:00Z' }), null, 'weeks apart')
})

test('the merged report: RotoWire’s status wins, adds who ESPN misses; inactive is out, active is off the report', () => {
  const players = new Map([
    ['1', { id: '1', name: 'A One', teamId: '9', pos: 'WR' }],
    ['2', { id: '2', name: 'B Two', teamId: '9', pos: 'RB' }],
    ['3', { id: '3', name: 'C Three', teamId: '9', pos: 'TE' }],
    ['4', { id: '4', name: 'D Four', teamId: '9', pos: 'QB' }],
  ])
  const espn = new Map([['9', [{ athleteId: '1', status: 'Questionable', detail: 'Ankle', teamId: '9' }, { athleteId: '3', status: 'Questionable', teamId: '9' }]]])
  const rw = {
    injuries: new Map([
      ['1', { status: 'Out', detail: 'Ankle sprain (left)' }],
      ['2', { status: 'Doubtful', detail: 'Knee' }],
    ]),
    gameday: new Map([
      ['3', { active: true }],
      ['4', { active: false }],
    ]),
  }
  const out = mergeInjuries(espn, rw, players, () => 'XX')
  const list = out.get('9')
  const by = (id) => list.find((i) => i.athleteId === id)
  assert.deepEqual([by('1').status, by('1').detail, by('1').espnStatus, by('1').source], ['Out', 'Ankle sprain (left)', 'Questionable', 'rotowire'])
  assert.deepEqual([by('2').status, by('2').name, by('2').teamAbbr], ['Doubtful', 'B Two', 'XX'])
  assert.equal(by('3'), undefined, 'active on game day: off the report')
  assert.deepEqual([by('4').status, by('4').detail, by('4').inactive], ['Out', 'Inactive', true])
  // ESPN's lists are untouched
  assert.equal(espn.get('9')[0].status, 'Questionable')
  assert.equal(espn.get('9').length, 2)
})

test('practice days count only in the run-up to his next game', () => {
  const players = [{ id: '7', name: 'Sam Seven', teamId: '9', pos: 'WR' }]
  const teams = [{ id: '9', abbr: 'DAL' }, { id: '10', abbr: 'PHI' }]
  const games = [{ id: 'g', home: { id: '10' }, away: { id: '9' }, date: '2026-12-07T01:20Z', status: { state: 'pre' } }]
  const days = {
    '2026-11-27': [{ first: 'Sam', last: 'Seven', name: 'Sam Seven', team: 'DAL', pos: 'WR', status: 'DNP' }],
    '2026-12-03': [{ first: 'Sam', last: 'Seven', name: 'Sam Seven', team: 'DAL', pos: 'WR', status: 'Limited' }],
    '2026-12-04': [{ first: 'Sam', last: 'Seven', name: 'Sam Seven', team: 'DAL', pos: 'WR', status: 'Full' }],
  }
  const o = buildOverlay({ league: 'nfl', data: { practice: { week: 14, days } }, players, teams, games })
  assert.deepEqual(o.practice.get('7').map((d) => `${d.status} ${d.day}`), ['Limited Thu', 'Full Fri'])
  // a team with no game left this week: nothing
  assert.equal(buildOverlay({ league: 'nfl', data: { practice: { week: 14, days } }, players, teams, games: [] }).practice.size, 0)
})

test('weather: wind and snow push passing and kicking down and the run up; a dome takes it out', () => {
  const windy = weatherRead({ wind: 23, precip: 20, condition: 'Windy', dome: false, tempLow: 48, tempHigh: 55 })
  assert.equal(windy.level, 2)
  assert.equal(windy.text, 'wind 23 mph, 52°F')
  assert.equal(weatherEffect('passYds', windy), -0.08)
  assert.equal(weatherEffect('kickPts', windy), -0.1)
  assert.equal(weatherEffect('rushAtt', windy), 0.03)
  assert.equal(weatherEffect('rushYds', windy), 0)
  assert.equal(weatherRead({ wind: 30, dome: true }).level, 0)
  assert.equal(weatherEffect('passYds', weatherRead({ wind: 30, dome: null }, { indoor: true })), 0)
  const snow = weatherRead({ wind: 8, precip: 80, condition: 'Snow', dome: false })
  assert.equal(snow.level, 2)
  assert.equal(weatherRead({ wind: 9, precip: 10, condition: 'Clear', dome: false }).level, 0)
  const over = weatherNote({ market: 'passYds', side: 'o', read: windy, effect: -0.08 })
  assert.equal(over.tone, 'against')
  assert.match(over.text, /^Forecast: wind 23 mph, 52°F\. It cuts into passing, so the projection is 8% lower\.$/)
  assert.equal(weatherNote({ market: 'passYds', side: 'u', read: windy, effect: -0.08 }).tone, 'for')
  assert.equal(weatherNote({ market: 'rushAtt', side: 'o', read: windy, effect: 0.03 }).tone, 'for')
  assert.equal(weatherNote({ market: 'anyTd', side: 'o', read: windy, effect: 0 }), null)
})

// ---- the layer on the board -------------------------------------------------------------------

async function boardWith(api, { store = createStore({ driver: 'memory' }), now = clock() } = {}) {
  const rotowire = createRotowire({ http: api, store, now, envKey: () => null })
  const { http } = fixtureHttp()
  const engine = createEngine({ mode: 'lazy', http, store, now, rotowire })
  await loadAll(engine)
  return { engine, rotowire, store, now }
}

test('without a key nothing is asked for and the board is as it was', async () => {
  const api = fakeApi()
  const { engine } = await boardWith(api)
  await engine.runTask('rotowire')
  assert.equal(api.calls.length, 0)
  const s = engine.status().rotowire
  assert.equal(s.on, false)
  assert.ok(Object.values(s.feeds).every((f) => f.status === 'off'))
  const dak = engine.views.allRows().rows.find((r) => r.playerId === DAK && r.market === 'passYds')
  assert.equal(dak.weather, null)
  assert.equal(dak.outside, null)
  assert.ok(!dak.notes.some((n) => ['weather', 'practice', 'outside'].includes(n.key)))
})

test('with a key: the report, practice, inactives, weather, projections and news reach the board', async () => {
  const api = fakeApi()
  const { engine, rotowire } = await boardWith(api)
  const rowOf = (pid, market) => engine.views.allRows().rows.find((r) => r.playerId === pid && r.market === market)
  const dakBefore = rowOf(DAK, 'passYds')
  const kickBefore = rowOf(AUBREY, 'kickPts')
  assert.ok(rowOf(LAMB, 'recYds'), 'Lamb is on the board before')
  assert.equal(engine.wh.injuryOf(BARKLEY)?.severity, 'questionable')

  const info = await rotowire.setKey(KEY)
  assert.deepEqual([info.on, info.from, info.tail], [true, 'admin', 'cdef'])
  assert.ok(!JSON.stringify(info).includes(KEY), 'the key never comes back')
  await engine.runTask('rotowire')
  const st = engine.status().rotowire
  assert.equal(st.on, true)
  assert.deepEqual(Object.fromEntries(Object.entries(st.feeds).map(([k, f]) => [k, f.status])), { injuries: 'ok', practice: 'ok', inactives: 'ok', weather: 'ok', projections: 'ok', news: 'ok' })
  assert.equal(st.matched.injuries.matched, 1)
  assert.equal(st.matched.injuries.missed, 1, 'a player nobody has stays unmatched')
  assert.ok(api.calls.every((c) => c.q.format === 'json'))
  assert.equal(api.calls.find((c) => c.path.endsWith('Weather.php')).q.week, '7')
  assert.equal(api.calls.find((c) => c.path.endsWith('Updates.php')).q.hours, '48')

  // the report: Lamb out (RotoWire) and off the board; Walker inactive; Barkley active, off the report
  assert.deepEqual([engine.wh.injuryOf(LAMB)?.status, engine.wh.injuryOf(LAMB)?.source], ['Out', 'rotowire'])
  assert.equal(rowOf(LAMB, 'recYds'), undefined)
  assert.equal(engine.wh.injuryOf(WALKER)?.status, 'Out')
  assert.equal(engine.wh.injuryOf(WALKER)?.inactive, true)
  assert.equal(engine.wh.injuryOf(BARKLEY), null)
  assert.ok(engine.views.statusOf(DAK) == null, 'last week’s inactives never apply')
  // the game page lists the merged report
  const g = engine.views.game(DAL_PHI)
  assert.ok(g.away.injuries.some((i) => i.athleteId === LAMB && i.status === 'Out'))
  assert.ok(!g.home.injuries.some((i) => i.athleteId === BARKLEY))
  // the forecast: RotoWire's wind on the game page
  assert.deepEqual([g.weather.wind, g.weather.level, g.weather.dome, g.weather.source], [23, 2, false, 'RotoWire'])

  // weather and RotoWire's projection move Dak's passing yards down, and the read says why
  const dak = rowOf(DAK, 'passYds')
  const overP = (r) => (r.side === 'u' ? 1 - r.prob : r.prob)
  assert.ok(dak.proj < dakBefore.proj * 0.95, `${dak.proj} vs ${dakBefore.proj}`)
  assert.ok(overP(dak) < overP(dakBefore))
  assert.deepEqual([dak.weather.level, dak.weather.effect], [2, -0.08])
  const wxNote = dak.notes.find((n) => n.key === 'weather')
  assert.equal(wxNote.tone, dak.side === 'o' ? 'against' : 'for')
  assert.deepEqual([dak.outside.src, dak.outside.proj], ['RotoWire', 240])
  assert.match(dak.notes.find((n) => n.key === 'outside').text, /^RotoWire projects 240\.0, /)
  // kicking in the wind
  const kick = rowOf(AUBREY, 'kickPts')
  assert.ok(kick.proj < kickBefore.proj)
  // Pickens: projected well over his line, but he missed Friday's practice
  const pick = rowOf(PICKENS, 'recYds')
  assert.equal(pick.outside.v, pick.side === 'o' ? 'agree' : 'against')
  assert.deepEqual(pick.practice, [{ day: 'Fri', status: 'DNP' }])
  const pn = pick.notes.find((n) => n.key === 'practice')
  assert.equal(pn.tone, pick.side === 'o' ? 'against' : 'info')
  assert.match(pn.text, /^Practice this week: Did not practice/)
  // Ferguson's anytime TD: RotoWire's 0.55 is about a 42% chance
  const ferg = rowOf(FERGUSON, 'anyTd')
  assert.match(ferg.notes.find((n) => n.key === 'outside').text, /^RotoWire projects 0\.55 touchdowns, about a 42% chance of one\.$/)
  assert.equal(ferg.outside.v, 'agree')

  // the list card carries the layer, compactly
  const card = engine.views.card(dak)
  assert.deepEqual([card.wx.level, card.outside.v != null, card.prac], [2, true, null])
  // news: headlines for everyone, the notes for members
  const free = engine.views.newsFor(PICKENS)
  assert.deepEqual([free[0].headline, free[0].notes, free[0].source], ['Pickens misses Friday practice', null, 'RotoWire'])
  assert.equal(engine.views.newsFor(PICKENS, { member: true })[0].analysis, 'His status for Monday is in question.')
  const feed = await engine.news.view({ member: false })
  assert.equal(feed.latest[0].headline, 'Pickens misses Friday practice')
  assert.equal(feed.latest[0].notes, null)
  assert.equal(feed.latest[0].player.id, PICKENS)
})

test('the builder and the lock keep out who missed practice and passing into a strong wind', async () => {
  const api = fakeApi()
  const { engine, rotowire } = await boardWith(api)
  await rotowire.setKey(KEY)
  await engine.runTask('rotowire')
  for (const risk of ['safe', 'balanced']) {
    const out = engine.views.build({ risk, legs: 2, target: 200 })
    const legs = out.builds.flatMap((b) => b.legs)
    assert.ok(!legs.some((l) => l.playerId === PICKENS), `${risk}: no Pickens`)
    if (risk === 'balanced') assert.ok(out.funnel.practice >= 1, 'counted')
  }
  const safe = engine.views.build({ risk: 'safe', legs: 2, target: 200 })
  assert.ok(!safe.builds.flatMap((b) => b.legs).some((l) => l.gameId === DAL_PHI && ['passYds', 'passCmp', 'recYds', 'kickPts', 'longRec'].includes(l.market) && l.side === 'o'), 'no overs into the wind')
  const long = engine.views.build({ risk: 'longshot', legs: 3, target: 1000 })
  assert.equal(long.funnel.practice, 0, 'longshots take the risk')
  const lock = engine.views.lock()
  for (const l of lock.lock?.legs || []) assert.notEqual(l.playerId, PICKENS)
})

test('instances share each fetch through the store; practice days add up; news piles up without repeats', async () => {
  const store = createStore({ driver: 'memory' })
  const now = clock()
  const api = fakeApi()
  const a = await boardWith(api, { store, now })
  await a.rotowire.setKey(KEY)
  await a.engine.runTask('rotowire')
  const first = api.calls.length
  assert.equal(first, 6)
  // a second instance starts from what the first saved, and asks for nothing yet
  const b = await boardWith(api, { store, now })
  await b.engine.runTask('rotowire')
  assert.equal(api.calls.length, first, 'nothing fetched twice')
  assert.equal(b.engine.wh.injuryOf(LAMB)?.status, 'Out')
  assert.ok(b.engine.views.allRows().rows.some((r) => r.playerId === DAK && r.weather))
  // a day later: Saturday's practice report adds to Friday's, and the news asks for the hours since
  now.add(24 * 3_600_000)
  api.table['/Football/NFL/PracticeReport.php'] = { Date: '2026-10-24', Week: 7, Season: 2026, Players: [{ FirstName: 'George', LastName: 'Pickens', Position: 'WR', Team: team('DAL'), Id: 'rw-pick', Status: 'Limited' }] }
  api.table['/Football/NFL/News/Updates.php'] = { Updates: [{ Id: 'n1', DateTime: '2026-10-24T20:10:00-04:00', Headline: 'Pickens misses Friday practice', Player: { FirstName: 'George', LastName: 'Pickens', Id: 'rw-pick' }, Team: team('DAL') }, { Id: 'n3', DateTime: '2026-10-25T19:00:00-04:00', Headline: 'Pickens back at practice', Player: { FirstName: 'George', LastName: 'Pickens', Id: 'rw-pick' }, Team: team('DAL') }] }
  await a.engine.runTask('rotowire')
  const news = api.calls.filter((c) => c.path.endsWith('Updates.php'))
  assert.equal(news.at(-1).q.hours, '25')
  assert.deepEqual(a.engine.wh.practiceOf(PICKENS).map((d) => `${d.status} ${d.day}`), ['DNP Fri', 'Limited Sat'])
  assert.deepEqual(a.engine.views.newsFor(PICKENS).map((n) => n.headline), ['Pickens back at practice', 'Pickens misses Friday practice'])
})

test('a feed the plan doesn’t include is asked about again in hours, not minutes; a missing path tries the other style', async () => {
  const table = replies()
  table['/Football/NFL/WeeklyProjections.php'] = { status: 403 }
  // the documented path is missing: the older style answers
  table['/Football/get-nfl-practice-report.php'] = table['/Football/NFL/PracticeReport.php']
  delete table['/Football/NFL/PracticeReport.php']
  const api = fakeApi(table)
  const now = clock()
  const restore = withEnv({ APEX_LOG_LEVEL: 'debug' })
  const lines = []
  const orig = { error: console.error, log: console.log }
  console.error = (...a) => lines.push(a.join(' '))
  console.log = (...a) => lines.push(a.join(' '))
  try {
    const { engine, rotowire } = await boardWith(api, { now })
    await rotowire.setKey(KEY)
    await engine.runTask('rotowire')
    const st = engine.status().rotowire.feeds
    assert.equal(st.projections.status, 'denied')
    assert.equal(st.practice.status, 'ok')
    const asked = () => api.calls.filter((c) => c.path.endsWith('WeeklyProjections.php')).length
    const n = asked()
    now.add(30 * 60_000)
    await engine.runTask('rotowire')
    assert.equal(asked(), n, 'not again after half an hour')
    now.add(6 * 3_600_000)
    await engine.runTask('rotowire')
    assert.equal(asked(), n + 1, 'again after six hours')
    // the older path is remembered
    assert.equal(api.calls.filter((c) => c.path === '/Football/NFL/PracticeReport.php').length, 1)
  } finally {
    console.error = orig.error
    console.log = orig.log
    restore()
  }
  assert.ok(lines.some((l) => /rotowire feed failed/.test(l)), 'the refusal is logged')
  assert.ok(!lines.some((l) => l.includes(KEY)), 'never the key')
  assert.ok(!lines.some((l) => l.includes('key=')), 'never a URL with it')
})

test('admin: the key goes in behind the admin password, never comes back out, and the check reports each feed', async () => {
  const ADMIN = 'test-admin-key-0123456789abcdef'
  const restoreEnv = withEnv({ OPENAI_API_KEY: null, APEX_PAYWALL: null, APEX_AUTH: null, K_SERVICE: null, VERCEL: null, APEX_LOG_LEVEL: 'error', ADMIN_SPORTS_KEY: ADMIN, ROTOWIRE_API_KEY: null })
  const now = clock()
  const store = createStore({ driver: 'memory' })
  const api = fakeApi()
  const rotowire = createRotowire({ http: api, store, now, envKey: () => null })
  const { http } = fixtureHttp()
  const made = createApexApp({ engineMode: 'lazy', http, store, anthropicKey: () => null, oddsKey: () => null, now, rotowire })
  const srv = await serve(made.app)
  try {
    assert.equal((await srv.post('/api/admin/feeds/rotowire', { key: KEY })).status, 401)
    assert.equal((await srv.get('/api/admin/feeds')).status, 401)
    const login = await srv.post('/api/admin/login', { password: ADMIN })
    const adm = { cookie: String(login.headers.get('set-cookie')).split(';')[0] }
    const empty = await srv.get('/api/admin/feeds', { headers: adm })
    assert.equal(empty.body.key.on, false)
    assert.equal((await srv.post('/api/admin/feeds/rotowire', { key: 'no' }, { headers: adm })).body.code, 'bad_key')
    const set = await srv.post('/api/admin/feeds/rotowire', { key: KEY }, { headers: adm })
    assert.equal(set.status, 200, set.text)
    assert.ok(!set.text.includes(KEY), 'the reply never has the key')
    assert.deepEqual([set.body.key.on, set.body.key.tail], [true, 'cdef'])
    const nfl = set.body.check.feeds.filter((f) => f.league === 'nfl')
    assert.deepEqual(nfl.map((f) => [f.feed, f.ok]), [['injuries', true], ['practice', true], ['inactives', true], ['weather', true], ['projections', true], ['news', true]])
    assert.equal(nfl.find((f) => f.feed === 'weather').rows, 2)
    assert.deepEqual(nfl.find((f) => f.feed === 'injuries').top, ['Players'])
    assert.ok(nfl.find((f) => f.feed === 'projections').fields.includes('receivingyards'))
    // leagues the fake doesn't answer: not found, said plainly
    const nba = set.body.check.feeds.find((f) => f.league === 'nba' && f.feed === 'injuries')
    assert.deepEqual([nba.ok, nba.code], [false, 'not_found'])
    // what the check fetched is on the board already, and on /status (no key there either)
    await made.engines.nfl.runTask('rotowire')
    const status = await srv.get('/api/nfl/status')
    assert.equal(status.body.rotowire.on, true)
    assert.equal(status.body.rotowire.feeds.weather.status, 'ok')
    assert.ok(!status.text.includes(KEY))
    const view = await srv.get('/api/admin/feeds', { headers: adm })
    assert.equal(view.body.leagues.find((l) => l.league === 'nfl').feeds.injuries.status, 'ok')
    assert.ok(!view.text.includes(KEY))
    // a player's news: the headline for everyone
    const news = await srv.get(`/api/nfl/players/${PICKENS}/news`)
    assert.equal(news.status, 200)
    assert.equal(news.body.news[0].headline, 'Pickens misses Friday practice')
    assert.equal(news.body.news[0].notes, null)
    // taken out
    const off = await srv.post('/api/admin/feeds/rotowire/remove', {}, { headers: adm })
    assert.equal(off.body.key.on, false)
  } finally {
    await srv.close()
    for (const e of Object.values(made.engines || {})) e.stop()
    restoreEnv()
  }
})
