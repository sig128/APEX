// Data feeds: the RotoWire key, and what it opens. The key is pasted once; the server keeps it and
// never sends it back (only its last four characters). Saving asks every feed once and shows what
// each one returned.
import { useCallback, useEffect, useState } from 'react'
import { adminApi } from './adminApi.js'
import { ago } from '../lib/format.js'
import { LEAGUE } from './numbers.js'

const RESULT = {
  denied: 'Not in your plan',
  refused: 'Refused',
  not_found: 'Not offered',
  busy: 'Too many requests, try again soon',
  timeout: 'Didn’t answer in time',
  upstream: 'RotoWire had an error',
  network: 'Couldn’t reach RotoWire',
  bad_reply: 'Sent something unreadable',
  no_key: 'No key',
}
const STATE = { ok: 'Working', denied: 'Not in your plan', refused: 'Refused', error: 'Failing', off: 'Off' }
const FEED_ORDER = ['injuries', 'practice', 'inactives', 'weather', 'projections', 'news']
const FEED_LABEL = { injuries: 'Injury report', practice: 'Practice report', inactives: 'Game-day inactives', weather: 'Weather', projections: 'Weekly projections', news: 'Player news' }

export function Feeds({ onLocked }) {
  const [view, setView] = useState(null)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(null)
  const [check, setCheck] = useState(null)
  const [msg, setMsg] = useState(null)

  const load = useCallback(async () => {
    try {
      setView(await adminApi('/api/admin/feeds'))
    } catch (e) {
      if (!onLocked?.(e)) setMsg({ ok: false, text: e.message })
    }
  }, [onLocked])
  useEffect(() => {
    load()
  }, [load])

  const run = async (what, fn) => {
    setBusy(what)
    setMsg(null)
    try {
      await fn()
      await load()
    } catch (e) {
      if (!onLocked?.(e)) setMsg({ ok: false, text: e.message })
    } finally {
      setBusy(null)
    }
  }
  const save = (e) => {
    e.preventDefault()
    if (!key.trim()) return
    run('save', async () => {
      const out = await adminApi('/api/admin/feeds/rotowire', { method: 'POST', body: { key: key.trim() } })
      setKey('')
      setCheck(out.check)
      const works = out.check?.feeds?.filter((f) => f.ok).length || 0
      setMsg({ ok: works > 0, text: works ? `Saved. ${works} of ${out.check.feeds.length} feeds answered.` : 'Saved, but no feed answered. Check the key, or what RotoWire says below.' })
    })
  }
  const recheck = () =>
    run('check', async () => {
      const out = await adminApi('/api/admin/feeds/rotowire/check', { method: 'POST', body: {} })
      setCheck(out.check)
    })
  const remove = () => {
    if (!window.confirm('Remove the RotoWire key? Weather, practice reports and RotoWire’s projections and news go away until a key is added again.')) return
    run('remove', async () => {
      await adminApi('/api/admin/feeds/rotowire/remove', { method: 'POST', body: {} })
      setCheck(null)
      setMsg({ ok: true, text: 'Removed. The board is back to ESPN’s report alone.' })
    })
  }

  const k = view?.key
  const leagues = (view?.leagues || []).filter((l) => l.on || Object.values(l.feeds || {}).some((f) => f.status !== 'off'))
  return (
    <section className="adm-panel adm-feeds" aria-labelledby="adm-feeds-h">
      <h3 className="adm-h3" id="adm-feeds-h">
        RotoWire
      </h3>
      <p className="adm-note adm-feeds__lede">Injury and practice reports, game-day inactives, weather, projections and player news. They feed the board’s reads, the builder and the lock. Without a key the board runs on ESPN’s report alone.</p>

      {k?.on && (
        <div className="adm-feeds__key">
          <p>
            Key ending in <b className="num">…{k.tail}</b>
            {k.from === 'env' ? ', from the server’s settings' : k.setAt ? `, added ${ago(k.setAt)}` : ''}.
          </p>
          <div className="row">
            <button type="button" className="btn btn--quiet btn--s" onClick={recheck} disabled={Boolean(busy)}>
              {busy === 'check' ? 'Checking…' : 'Check every feed'}
            </button>
            {k.from !== 'env' && (
              <button type="button" className="btn btn--quiet btn--s" onClick={remove} disabled={Boolean(busy)}>
                Remove key
              </button>
            )}
          </div>
        </div>
      )}

      <form className="adm-feeds__form" onSubmit={save}>
        <label className="field">
          <span>{k?.on ? 'Replace the key' : 'RotoWire API key'}</span>
          <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} placeholder="Paste it as RotoWire sent it" aria-describedby="adm-feeds-keep" />
        </label>
        <button type="submit" className="btn btn--lime" disabled={!key.trim() || Boolean(busy)}>
          {busy === 'save' ? 'Saving and checking…' : 'Save and check'}
        </button>
      </form>
      <p className="adm-note" id="adm-feeds-keep">
        Kept on the server, where only PropPickz reads it. It never comes back to this page.
      </p>
      {msg && <p className={msg.ok ? 'form-ok' : 'form-err'}>{msg.text}</p>}

      {check?.feeds?.length > 0 && <CheckTable feeds={check.feeds} />}

      {leagues.length > 0 && (
        <>
          <h4 className="adm-feeds__h4">On the board now</h4>
          <table className="adm-table adm-table--tight adm-feeds__now">
            <thead>
              <tr>
                <th scope="col">League</th>
                {FEED_ORDER.map((f) => (
                  <th key={f} scope="col" className="adm-hide-s">
                    {FEED_LABEL[f]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {leagues.map((l) => (
                <tr key={l.league}>
                  <th scope="row">{LEAGUE[l.league] || l.league.toUpperCase()}</th>
                  {FEED_ORDER.map((f) => {
                    const s = l.feeds?.[f]
                    if (!s) return <td key={f} className="adm-hide-s muted">–</td>
                    return (
                      <td key={f} className={`adm-hide-s adm-feeds__cell is-${s.status}`}>
                        {STATE[s.status] || s.status}
                        {s.status === 'ok' && s.at ? <span className="muted"> {ago(s.at)}</span> : null}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  )
}

/** Each feed's answer to the check: what came back, or what RotoWire said. */
function CheckTable({ feeds }) {
  return (
    <table className="adm-table adm-table--tight adm-feeds__check">
      <caption className="sr-only">What each feed returned</caption>
      <thead>
        <tr>
          <th scope="col">League</th>
          <th scope="col">Feed</th>
          <th scope="col">Result</th>
          <th scope="col" className="num-col">
            Rows
          </th>
        </tr>
      </thead>
      <tbody>
        {feeds.map((f) => (
          <tr key={`${f.league}:${f.feed}`} className={f.ok ? 'is-ok' : 'is-no'}>
            <th scope="row">{LEAGUE[f.league] || f.league.toUpperCase()}</th>
            <td>{f.label}</td>
            <td>
              <span className={`adm-feeds__res ${f.ok ? 'is-ok' : f.code === 'denied' || f.code === 'not_found' ? 'is-off' : 'is-bad'}`}>{f.ok ? 'Works' : RESULT[f.code] || f.code}</span>
              {f.said && <span className="muted"> “{f.said}”</span>}
              {f.ok && f.rows === 0 && (f.top?.length > 0 || f.sample?.length > 0) && (
                <details className="adm-feeds__shape">
                  <summary>Nothing read from it: what came back</summary>
                  <p className="muted small">Top: {f.top.join(', ') || 'none'}</p>
                  <p className="muted small">First row: {f.sample.join(', ') || 'none'}</p>
                </details>
              )}
            </td>
            <td className="num-col num">{f.ok ? f.rows.toLocaleString() : '–'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
