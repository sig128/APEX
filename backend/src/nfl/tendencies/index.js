// The tendencies layer for a league engine: built from nflverse twice a day in season, kept in
// the store so a fresh server instance starts with the last build instead of downloading again.
import { buildTendencies } from './build.js'
import { log } from '../../lib/log.js'

const NS = 'tendencies'
const HOUR = 3_600_000
const FRESH = 12 * HOUR
const RETRY = HOUR

export { tendencyRead, TENDENCY_MARKETS } from './read.js'
export { createNflverse } from './source.js'

/**
 * source: { load(season) } (see source.js), or null to switch the layer off. get() is the latest
 * build or null; due(season) says whether to build again; refresh(season) builds and saves.
 */
export function createTendencies({ source, store, now = () => Date.now() } = {}) {
  let T = null
  let restored = false
  let tried = 0
  let failed = null

  async function restore(season) {
    if (restored || !store) return T
    restored = true
    try {
      const doc = await store.get(NS, String(season))
      if (doc?.v === 1 && doc.season === season && (!T || doc.at > T.at)) T = doc
    } catch (e) {
      log.warn('tendencies restore failed', { err: String(e?.message || e) })
    }
    return T
  }

  const due = (season) => Boolean(source) && (!T || T.season !== season || now() - T.at > FRESH) && now() - tried > (failed ? RETRY : 10 * 60_000)

  async function refresh(season) {
    tried = now()
    try {
      const data = await source.load(season)
      const next = buildTendencies(data, { season, now: now() })
      if (!Object.keys(next.players).length || !Object.keys(next.teams).length) throw new Error('nflverse had no games for this season yet')
      T = next
      failed = null
      if (store) await store.set(NS, String(season), next).catch((e) => log.warn('tendencies save failed', { err: String(e?.message || e) }))
      log.info('tendencies built', { season, through: next.through, players: Object.keys(next.players).length })
      return T
    } catch (e) {
      failed = { at: now(), err: String(e?.message || e).slice(0, 200) }
      throw e
    }
  }

  return {
    get: () => T,
    restore,
    due,
    refresh,
    status: () => ({ on: Boolean(source), season: T?.season ?? null, through: T?.through ?? null, at: T?.at ?? null, players: T ? Object.keys(T.players).length : 0, failed }),
  }
}
