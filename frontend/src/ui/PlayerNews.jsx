import { Link } from 'react-router-dom'
import { useApi } from '../lib/useApi.js'
import { useAuth } from '../context/AuthContext.jsx'
import { apiOf } from '../lib/sport.js'

// RotoWire's latest on a player (when the server has a RotoWire key): the headline for everyone,
// the note and RotoWire's analysis for members. Nothing at all when there's no news.

const when = (t) => {
  if (!t) return ''
  const m = Math.round((Date.now() - t) / 60_000)
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`
}
const PRACTICE = { DNP: 'Did not practice', Limited: 'Limited', Full: 'Full' }

/** "Did not practice Fri, Limited Sat": a player's practice week. */
export function practiceLine(days) {
  if (!days?.length) return ''
  return days.map((d) => `${PRACTICE[d.status] || d.status}${d.day ? ` ${d.day}` : ''}`).join(', ')
}

export function PlayerNews({ sport, playerId, name }) {
  const { user } = useAuth()
  const { data } = useApi(playerId ? `${apiOf(sport)}/players/${encodeURIComponent(playerId)}/news${user ? '?u=1' : ''}` : null, { maxAgeMs: 60_000 })
  const list = data?.news || []
  if (!list.length) return null
  return (
    <section className="pnews" aria-labelledby={`pnews-${playerId}`}>
      <h2 className="pnews__h" id={`pnews-${playerId}`}>
        Latest on {name}
      </h2>
      <ul className="pnews__list">
        {list.map((n) => (
          <li key={n.id} className="pnews__item">
            <p className="pnews__top">
              <b>{n.headline}</b>
              <span className="pnews__when">{when(n.at)}</span>
            </p>
            {n.notes && <p className="pnews__note">{n.notes}</p>}
            {n.analysis && <p className="pnews__analysis">{n.analysis}</p>}
          </li>
        ))}
      </ul>
      {data.locked && (
        <p className="pnews__lock">
          The full note and RotoWire’s analysis are part of Pro. <Link to="/pricing">See Pro</Link>
        </p>
      )}
      <p className="pnews__src">News from RotoWire.</p>
    </section>
  )
}
