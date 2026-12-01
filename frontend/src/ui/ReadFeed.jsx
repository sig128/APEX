/**
 * The read behind a prop's numbers: the bottom line, then each reason in plain words, marked as
 * helping the pick, hurting it, or just context. The notes weigh the hit rate against tonight's
 * opponent (how the player does against defenses like this one), head to head, the projection,
 * the recent trend, injuries and line moves.
 */
const MARK = { for: '+', against: '−', info: '•' }
const SAY = { for: 'Helps the pick: ', against: 'Hurts the pick: ', info: '' }

export function ReadFeed({ p }) {
  if (!p?.read && !p?.notes?.length) return null
  return (
    <section className="read-feed" aria-label="The read">
      {p.read && (
        <p className={`read-feed__lean is-${p.read.lean}`}>
          <b>{p.read.label}:</b> {p.read.text}
        </p>
      )}
      {p.notes?.length > 0 && (
        <ul className="read-feed__list">
          {p.notes.map((n) => (
            <li key={n.key} className={`read-feed__item is-${n.tone}`}>
              <span className="read-feed__mark" aria-hidden="true">
                {MARK[n.tone] || MARK.info}
              </span>
              <span>
                {SAY[n.tone] && <span className="sr-only">{SAY[n.tone]}</span>}
                {n.text}
              </span>
            </li>
          ))}
        </ul>
      )}
      {p.notes?.some((n) => RW_NOTES.has(n.key)) && <p className="read-feed__src">Forecast, practice and projection notes: RotoWire.</p>}
    </section>
  )
}
const RW_NOTES = new Set(['weather', 'practice', 'outside'])

const VERDICT = { agree: 'His usage backs it', against: 'His usage is against it', neutral: 'His usage has no strong lean' }

/**
 * The second opinion (members, NFL): what the player's usage and his team's habits say about
 * this side of the line, from nflverse: his share of the targets or carries lately and on the
 * season, his snaps, his red-zone looks, how often his offense throws and how fast it plays.
 */
export function UsageFeed({ usage, layer }) {
  if (!usage?.notes?.length) return null
  const tone = usage.v === 'agree' ? 'for' : usage.v === 'against' ? 'against' : 'mixed'
  return (
    <section className="read-feed read-feed--usage" aria-label="The usage">
      <p className={`read-feed__lean is-${tone}`}>
        <b>{VERDICT[usage.v] || 'His usage'}</b>
        {usage.p != null ? `: it gives this side ${Math.round(usage.p * 100)}%.` : '.'}
      </p>
      <ul className="read-feed__list">
        {usage.notes.map((n, i) => (
          <li key={i} className={`read-feed__item is-${n.tone}`}>
            <span className="read-feed__mark" aria-hidden="true">
              {MARK[n.tone] || MARK.info}
            </span>
            <span>
              {SAY[n.tone] && <span className="sr-only">{SAY[n.tone]}</span>}
              {n.text}
            </span>
          </li>
        ))}
      </ul>
      {layer && (
        <p className="read-feed__src">
          Usage from{' '}
          <a href="https://github.com/nflverse" target="_blank" rel="noopener noreferrer">
            nflverse
          </a>{' '}
          through week {layer.through}.
        </p>
      )}
    </section>
  )
}
