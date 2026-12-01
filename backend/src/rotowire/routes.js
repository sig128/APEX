// /api/admin/feeds: the RotoWire key and what it opens, behind the admin password like the rest of
// /api/admin. The key goes in once and never comes back out (only its last four characters).
import express from 'express'
import { ApiError } from '../lib/router.js'
import { log, errText } from '../lib/log.js'
import { LEAGUES } from './index.js'

export function feedsAdminRoutes({ lock, rotowire, engines = {} }) {
  const r = express.Router()
  const wrap = (fn) => async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const who = lock.require(req)
      const out = await fn(req, who)
      if (!res.headersSent) res.json(out ?? { ok: true })
    } catch (e) {
      if (e instanceof ApiError) return res.status(e.status).json({ error: e.message, code: e.code })
      if (e?.status && e?.code) return res.status(e.status).json({ error: e.message, code: e.code })
      log.error('feeds route failed', { path: req.path, err: errText(e) })
      res.status(500).json({ error: 'That didn’t go through. Try again in a minute.', code: 'internal' })
    }
  }
  // each league's feeds as its engine sees them (no requests to RotoWire)
  const leagues = () =>
    Object.keys(LEAGUES)
      .filter((k) => engines[k])
      .map((k) => ({ league: k, ...(engines[k].status?.().rotowire || { on: false, feeds: {} }) }))

  r.get(
    '/',
    wrap(async () => ({ key: await rotowire.keyInfo(), leagues: leagues() })),
  )
  r.post(
    '/rotowire',
    wrap(async (req, who) => {
      const key = await rotowire.setKey(req.body?.key, who?.email || who?.uid || 'admin')
      // what it opens, asked once now (and saved for the board)
      const check = await rotowire.check()
      for (const e of Object.values(engines)) e.touch?.()
      return { key, check }
    }),
  )
  r.post(
    '/rotowire/remove',
    wrap(async () => ({ key: await rotowire.removeKey() })),
  )
  r.post(
    '/rotowire/check',
    wrap(async () => {
      const check = await rotowire.check()
      for (const e of Object.values(engines)) e.touch?.()
      return { key: check.key, check }
    }),
  )
  return r
}
