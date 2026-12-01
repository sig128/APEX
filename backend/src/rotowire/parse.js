// RotoWire's JSON, read into small plain shapes. The fields are the ones RotoWire documents
// (rotowire.readme.io), looked up without minding case, and a missing field is null, never a
// crash: a feed that changes shape shows up as "0 rows" on the admin page, not as an outage.

/** A field by any of its names, ignoring case. */
export function field(o, ...names) {
  if (!o || typeof o !== 'object') return undefined
  for (const n of names) if (Object.prototype.hasOwnProperty.call(o, n)) return o[n]
  const want = new Set(names.map((n) => n.toLowerCase()))
  const k = Object.keys(o).find((x) => want.has(x.toLowerCase()))
  return k === undefined ? undefined : o[k]
}
/** A list field (or the reply itself when it's a list). */
export function listOf(o, ...names) {
  if (Array.isArray(o)) return o
  const v = field(o, ...names)
  return Array.isArray(v) ? v : []
}
const str = (v) => (v == null ? null : String(v).trim() || null)
const num = (v) => {
  if (v == null || v === '') return null
  const x = typeof v === 'number' ? v : Number(String(v).replace(/[^0-9.+-]/g, ''))
  return Number.isFinite(x) ? x : null
}
const flag = (v) => (v == null ? null : v === true || v === 1 || v === '1' || /^(true|yes|y)$/i.test(String(v)))

function person(p) {
  const team = field(p, 'Team')
  const first = str(field(p, 'FirstName', 'First'))
  const last = str(field(p, 'LastName', 'Last'))
  return {
    rwId: str(field(p, 'Id', 'PlayerId', 'ID')),
    first,
    last,
    name: str(field(p, 'Name', 'FullName')) || [first, last].filter(Boolean).join(' ') || null,
    pos: str(field(p, 'Position', 'Pos')),
    team: str(team && typeof team === 'object' ? field(team, 'Code', 'Abbreviation', 'Abbr') : team) || str(field(p, 'TeamCode')),
  }
}

/** The injury report: everyone on it, healthy players left off. */
export function parseInjuries(json) {
  const out = []
  for (const p of listOf(json, 'Players', 'Injuries')) {
    const who = person(p)
    const inj = field(p, 'Injury') || {}
    const status = str(typeof inj === 'object' ? field(inj, 'Status') : inj) || str(field(p, 'Status'))
    if (!who.rwId && !who.name) continue
    out.push({
      ...who,
      status,
      type: str(field(inj, 'Type')),
      location: str(field(inj, 'Location')),
      detail: str(field(inj, 'Detail')),
      side: str(field(inj, 'Side')),
      returnDate: str(field(inj, 'ReturnDate')),
    })
  }
  return out
}

/** RotoWire's statuses in the words the board uses ("GTD" is a question mark; IR is out). */
export function normalStatus(s) {
  const x = String(s || '').trim()
  if (!x) return null
  const t = x.toLowerCase()
  if (t === 'ir' || /injured reserve/.test(t)) return 'Injured Reserve'
  if (/^pup\b|physically unable/.test(t)) return 'PUP'
  if (/^nfi\b|non.?football/.test(t)) return 'NFI'
  if (/suspen|^susp/.test(t)) return 'Suspended'
  if (/\bout\b|^o$|holdout/.test(t)) return 'Out'
  if (/doubt/.test(t)) return 'Doubtful'
  if (/question|^gtd$|game.?time/.test(t)) return 'Questionable'
  if (/day.?to.?day|^dtd$/.test(t)) return 'Day-To-Day'
  if (/probable/.test(t)) return 'Probable'
  return x[0].toUpperCase() + x.slice(1).toLowerCase()
}

/** Practice participation: "Full", "Limited" or "DNP" (did not practice). */
export function normalPractice(s) {
  const x = String(s || '').trim()
  if (!x) return null
  if (/did not|^dnp|not practice|^out$|^np$/i.test(x)) return 'DNP'
  if (/limited|^lp$|^l$/i.test(x)) return 'Limited'
  if (/full|^fp$|^f$/i.test(x)) return 'Full'
  return x
}

/** One day's practice report (NFL, Wednesday through Saturday in season). */
export function parsePractice(json) {
  const date = str(field(json, 'Date'))
  const players = []
  for (const p of listOf(json, 'Players')) {
    const who = person(p)
    const status = normalPractice(field(p, 'Status', 'Practice', 'Participation'))
    if (!status || (!who.rwId && !who.name)) continue
    players.push({ ...who, status })
  }
  return { date: date ? date.slice(0, 10) : null, week: num(field(json, 'Week')), season: num(field(json, 'Season')), players }
}

const teamsOf = (g) =>
  listOf(g, 'Teams').map((t) => ({
    rwId: str(field(t, 'Id')),
    code: str(field(t, 'Code', 'Abbreviation')),
    home: flag(field(t, 'IsHome')),
    players: listOf(t, 'Players'),
  }))

/** The week's inactives (NFL, 90 minutes before each kickoff). */
export function parseInactives(json) {
  const games = []
  for (const g of listOf(json, 'Games')) {
    const teams = teamsOf(g).map((t) => ({
      ...t,
      players: t.players
        .map((p) => {
          const act = field(p, 'IsActive', 'Active')
          return { ...person(p), team: t.code, active: act == null ? false : flag(act) }
        })
        .filter((p) => p.rwId || p.name),
    }))
    games.push({ rwId: str(field(g, 'Id')), at: str(field(g, 'DateTime', 'Date')), home: teams.find((t) => t.home)?.code || null, away: teams.find((t) => t.home === false)?.code || null, teams })
  }
  return { week: num(field(json, 'Week')), season: num(field(json, 'Season')), games }
}

/** "12 mph NW", "NW 10-15 mph", "Calm": the wind in mph (the top of a range), or null. */
export function windMph(text) {
  if (text == null) return null
  if (typeof text === 'number') return Number.isFinite(text) ? text : null
  const s = String(text)
  if (/calm/i.test(s)) return 0
  const ns = (s.match(/\d+(\.\d+)?/g) || []).map(Number).filter((x) => x >= 0 && x < 120)
  return ns.length ? Math.max(...ns) : null
}

/** The week's forecasts (NFL): temperature, wind, rain or snow, and whether it's a dome. */
export function parseWeather(json) {
  const games = []
  for (const g of listOf(json, 'Games')) {
    const w = field(g, 'Weather')
    const teams = teamsOf(g)
    const windText = str(field(w, 'Wind'))
    games.push({
      rwId: str(field(g, 'Id')),
      at: str(field(g, 'DateTime', 'Date')),
      home: teams.find((t) => t.home)?.code || null,
      away: teams.find((t) => t.home === false)?.code || null,
      weather:
        w && typeof w === 'object'
          ? {
              tempLow: num(field(w, 'TempLow', 'Low')),
              tempHigh: num(field(w, 'TempHigh', 'High')),
              condition: str(field(w, 'Condition', 'Conditions')),
              windText,
              wind: windMph(windText),
              precip: num(field(w, 'Precipitation', 'Precip')),
              dome: flag(field(w, 'Dome', 'IsDome')),
            }
          : null,
    })
  }
  return { week: num(field(json, 'Week')), season: num(field(json, 'Season')), games }
}

/** News updates: the headline, the note, RotoWire's analysis, who and when. */
export function parseNews(json) {
  const out = []
  for (const u of listOf(json, 'Updates', 'News', 'Items')) {
    const pl = field(u, 'Player') || {}
    const team = field(u, 'Team')
    const who = person({ ...pl, Team: team })
    const inj = field(u, 'Injury')
    const id = str(field(u, 'Id', 'NewsId', 'UpdateId'))
    if (!id) continue
    out.push({
      id,
      at: str(field(u, 'DateTime', 'Date', 'Published')),
      priority: num(field(u, 'Priority')),
      headline: str(field(u, 'Headline', 'Title')),
      notes: str(field(u, 'Notes', 'Note', 'Body')),
      analysis: str(field(u, 'Analysis')),
      injury: inj && typeof inj === 'object' ? str(field(inj, 'Status')) : null,
      ...who,
    })
  }
  return out
}

// what RotoWire calls each stat, flattened to lower-case letters (a nested { Passing: { Yards } }
// reads as "passingyards"), against the board's markets
const STAT_NAMES = {
  passYds: ['passingyards', 'passyards', 'passyds', 'passingyds', 'pyds'],
  passAtt: ['passingattempts', 'passattempts', 'passatt', 'patt'],
  passCmp: ['passingcompletions', 'passcompletions', 'passcmp', 'completions', 'passcomp'],
  passTd: ['passingtouchdowns', 'passingtds', 'passtouchdowns', 'passtds', 'passtd'],
  passInt: ['passinginterceptions', 'interceptionsthrown', 'passints', 'passint', 'interceptions'],
  rushAtt: ['rushingattempts', 'rushattempts', 'rushatt', 'carries', 'rushingcarries'],
  rushYds: ['rushingyards', 'rushyards', 'rushyds', 'rushingyds'],
  rushTd: ['rushingtouchdowns', 'rushingtds', 'rushtouchdowns', 'rushtds', 'rushtd'],
  rec: ['receivingreceptions', 'receptions', 'catches', 'rec'],
  recYds: ['receivingyards', 'recyards', 'recyds', 'receivingyds'],
  recTd: ['receivingtouchdowns', 'receivingtds', 'rectouchdowns', 'rectds', 'rectd'],
  targets: ['receivingtargets', 'targets'],
  fgMade: ['kickingfieldgoalsmade', 'fieldgoalsmade', 'fgmade', 'fgm'],
  xpMade: ['kickingextrapointsmade', 'extrapointsmade', 'xpmade', 'xpm'],
}

/** A player's numbers, nested objects flattened into one name: { Passing: { Yards: 251.3 } } is { passingyards: 251.3 }. */
export function flatStats(o, prefix = '', out = {}, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 3) return out
  for (const [k, v] of Object.entries(o)) {
    const key = String(k).toLowerCase().replace(/[^a-z0-9]/g, '')
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (/^(team|profile|injury|player|opponent|game)$/.test(key)) continue
      flatStats(v, prefix + key, out, depth + 1)
      continue
    }
    const x = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : null
    if (x == null || !Number.isFinite(x)) continue
    if (!(prefix + key in out)) out[prefix + key] = x
  }
  return out
}

/** The board's markets from one player's flattened numbers (exact names first, then a longer name ending in one). */
export function statsToMarkets(flat) {
  const keys = Object.keys(flat)
  const pick = (names) => {
    for (const n of names) if (n in flat) return flat[n]
    for (const n of names) {
      if (n.length < 8) continue
      const k = keys.find((x) => x.endsWith(n))
      if (k) return flat[k]
    }
    return null
  }
  const s = {}
  for (const [m, names] of Object.entries(STAT_NAMES)) {
    const v = pick(names)
    if (v != null && v >= 0) s[m] = v
  }
  const out = {}
  for (const m of ['passYds', 'passAtt', 'passCmp', 'passTd', 'passInt', 'rushAtt', 'rushYds', 'rec', 'recYds']) if (s[m] != null) out[m] = s[m]
  if (s.passYds != null) out.passRushYds = s.passYds + (s.rushYds || 0)
  if (s.rushYds != null || s.recYds != null) out.rushRecYds = (s.rushYds || 0) + (s.recYds || 0)
  if (s.rushTd != null || s.recTd != null) out.anyTd = (s.rushTd || 0) + (s.recTd || 0)
  if (s.fgMade != null) {
    out.fgMade = s.fgMade
    out.kickPts = s.fgMade * 3 + (s.xpMade || 0)
  }
  return out
}

/** The week's projections (NFL): each player's projected stats in the board's markets. */
export function parseProjections(json) {
  const players = []
  let sample = null
  const rows = listOf(json, 'Players', 'Projections')
  // some feeds group players by team
  const flat = rows.length ? rows : listOf(json, 'Teams').flatMap((t) => listOf(t, 'Players').map((p) => ({ ...p, Team: field(p, 'Team') || { Code: field(t, 'Code') } })))
  for (const p of flat) {
    const who = person(p)
    if (!who.rwId && !who.name) continue
    const stats = flatStats(p)
    if (!sample) sample = Object.keys(stats).slice(0, 40)
    const markets = statsToMarkets(stats)
    if (!Object.keys(markets).length) continue
    players.push({ ...who, markets })
  }
  return { week: num(field(json, 'Week')), season: num(field(json, 'Season')), players, fields: sample }
}
