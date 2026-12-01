import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useApi } from '../lib/useApi.js'
import { useTitle } from '../lib/hooks.js'
import { pct, odds, kickoff, ago, bookName } from '../lib/format.js'
import { toggleLeg } from '../lib/slip.js'
import { useSlip } from '../lib/useSlip.js'
import { Locked } from '../ui/Locked.jsx'
import { Headshot } from '../ui/Img.jsx'
import { HitChart } from '../ui/HitChart.jsx'
import { RateChip, Skeleton, ErrorBox, Empty, Pills } from '../ui/Bits.jsx'
import { useSport, apiOf, sp, sportInfo } from '../lib/sport.js'
import './BestPage.css'

// The best props: the whole top of the board, each one with what the home page gives its No. 1
// (hit rates, the last ten games, the read), and for the NFL a second opinion beside it: what the
// player's usage and his team's habits say (nflverse). Members only. The parlay builder is for
// when you can't choose; this is the list to choose from.

const SORTS = [
  { key: 'score', label: 'PropPickz score' },
  { key: 'agree', label: 'Both layers agree', usage: true },
  { key: 'prob', label: 'Most likely' },
  { key: 'edge', label: 'Best price' },
]
const SIDES = [
  { key: 'o', label: 'Overs' },
  { key: 'u', label: 'Unders' },
]
const PAGE = 10
const WINDOWS = ['L5', 'L10', 'L20', 'season', 'h2h']

export function BestPage() {
  const sport = useSport()
  const info = sportInfo(sport)
  useTitle(`Best ${info.name} props`)
  return (
    <div className="container page best">
      <header className="page-head">
        <h1 className="page-title">Best props</h1>
        <p className="page-sub">Every prop worth a look, ranked the way the board ranks them: hit rate, projection, matchup and role together. Each one shows its case{sport === 'nfl' ? ', and what the player’s usage says about it' : ''}.</p>
      </header>
      <Locked need="pro" real title="Best props">
        <BestList sport={sport} />
      </Locked>
    </div>
  )
}

function BestList({ sport }) {
  const [sort, setSort] = useState('score')
  const [market, setMarket] = useState(null)
  const [side, setSide] = useState(null)
  const [game, setGame] = useState('')
  const [shown, setShown] = useState(PAGE)
  const q = new URLSearchParams({ limit: '40', sort, ...(market ? { market } : {}), ...(side ? { side } : {}), ...(game ? { game } : {}) })
  const { data, error, loading, refresh } = useApi(`${apiOf(sport)}/best?${q}`, { maxAgeMs: 30_000 })
  const usageOn = Boolean(data?.layers?.usage)
  const props = data?.props || []
  const sorts = SORTS.filter((s) => !s.usage || usageOn)
  const markets = (data?.markets || []).slice(0, 9)
  const pick = (fn) => (v) => {
    fn(v)
    setShown(PAGE)
  }

  return (
    <div className="best__body">
      <div className="best__controls">
        <div className="seg best__sort" role="radiogroup" aria-label="Order">
          {sorts.map((s) => (
            <button key={s.key} type="button" role="radio" aria-checked={sort === s.key} className={sort === s.key ? 'is-on' : ''} onClick={() => pick(setSort)(s.key)}>
              {s.label}
            </button>
          ))}
        </div>
        <div className="best__filters">
          {markets.length > 1 && <Pills label="Market" options={[{ key: '', label: 'All' }, ...markets.map((m) => ({ key: m.key, label: m.label }))]} value={market || ''} onChange={(k) => pick(setMarket)(k || null)} />}
          <div className="best__row">
            <Pills label="Side" options={SIDES} value={side} onChange={pick(setSide)} />
            {data?.games?.length > 1 && (
              <select className="best__game" value={game} onChange={(e) => pick(setGame)(e.target.value)} aria-label="Game">
                <option value="">All games</option>
                {data.games.map((g) => (
                  <option key={g.id} value={String(g.id)}>
                    {g.away?.abbr} at {g.home?.abbr}, {kickoff(g.date)}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      </div>

      {error && !data && <ErrorBox error={error} onRetry={refresh} />}
      {loading && !data && <Skeleton kind="hero" rows={3} />}
      {data && (
        <>
          <p className="best__count muted small">
            {data.loading ? 'Still loading some players’ games, so the list may grow. ' : ''}
            {props.length ? `Top ${Math.min(props.length, data.total).toLocaleString()} of ${data.total.toLocaleString()} props, one per player.` : ''}
            {usageOn ? ` Usage from nflverse through week ${data.layers.usage.through}, updated ${ago(data.layers.usage.at)}.` : ''}
          </p>
          {!props.length && (
            <Empty title={sort === 'edge' ? 'No sportsbook prices on these right now' : 'Nothing matches that'}>
              {sort === 'edge' ? 'Best price needs posted prices. Try another order.' : 'Try fewer filters. The list fills in as lines post.'}
            </Empty>
          )}
          <ol className="best__list">
            {props.slice(0, shown).map((p, i) => (
              <li key={p.id}>
                <BestCard p={p} n={i + 1} sport={sport} usageOn={usageOn} />
              </li>
            ))}
          </ol>
          {props.length > shown && (
            <button type="button" className="btn btn--quiet best__more" onClick={() => setShown((n) => n + PAGE)}>
              Show {Math.min(PAGE, props.length - shown)} more
            </button>
          )}
          {usageOn && (
            <p className="best__src muted small">
              Usage, snaps and play-by-play: <a href="https://github.com/nflverse" target="_blank" rel="noopener noreferrer">nflverse</a>. Snap counts via Pro Football Reference.
            </p>
          )}
          {data.layers?.outside && <p className="best__src muted small">Projections, weather and practice reports: RotoWire.</p>}
        </>
      )}
    </div>
  )
}

/** One prop: who and what, the chance, the hit rates and last ten, then the two layers side by side. */
function BestCard({ p, n, sport, usageOn }) {
  const slip = useSlip()
  const on = slip.legs.some((l) => l.id === p.id)
  const wins = useMemo(() => WINDOWS.map((k) => p.windows?.find((w) => w.key === k && w.n)).filter(Boolean), [p.windows])
  const u = p.usage
  const verdict = !u ? null : u.v === 'agree' ? (p.prob >= 0.55 ? 'both' : 'usage') : u.v === 'against' ? 'split' : 'quiet'
  const VERDICT = {
    both: 'Both layers back it',
    usage: 'The usage backs it',
    split: 'The usage disagrees',
    quiet: 'The usage has no strong lean',
  }
  return (
    <article className={`bcard${n <= 3 ? ' is-top' : ''}${verdict ? ` is-${verdict}` : ''}`} aria-labelledby={`bc-${p.id}`}>
      <div className="bcard__rank num" aria-label={`Number ${n}`}>
        {n}
      </div>
      <div className="bcard__main">
        <header className="bcard__head">
          <Headshot src={p.headshot} name={p.name} size={52} className="bcard__img" />
          <div className="bcard__who">
            <h2 className="bcard__name" id={`bc-${p.id}`}>
              <Link to={sp(sport, `/player/${p.playerId}`)}>{p.name}</Link>
            </h2>
            <p className="bcard__meta">
              {p.pos} {p.teamAbbr} {p.home ? 'vs' : 'at'} {p.oppAbbr}, {kickoff(p.kickoff)}
            </p>
          </div>
          <div className="bcard__prob">
            <span className="num">{pct(p.prob)}</span>
            <span className="bcard__fair">
              fair <b className="num">{odds(p.fair)}</b>
            </span>
          </div>
        </header>
        <p className="bcard__bet">
          <Link to={sp(sport, `/prop/${encodeURIComponent(p.id)}`)}>{p.label}</Link>
          {p.shop?.price != null && (
            <span className="bcard__price">
              {' '}
              best <b className="num">{odds(p.shop.price)}</b>
              {p.shop.book ? ` at ${bookName(p.shop.book)}` : ''}
            </span>
          )}
        </p>
        {wins.length > 0 && (
          <div className="bcard__chips">
            {wins.map((w) => (
              <RateChip key={w.key} w={w} />
            ))}
          </div>
        )}
        {p.recent?.length > 0 && <HitChart games={p.recent} line={p.line} side={p.side} oneSided={p.oneSided} label="Last 10 games" height={150} />}

        <div className={`bcard__layers${usageOn ? '' : ' is-one'}`}>
          <section className="layer" aria-label="The game logs">
            <h3 className="layer__h">The numbers</h3>
            <Why notes={p.notes} fallback={p.matchup?.text ? `${p.matchup.text}.` : null} />
          </section>
          {usageOn && (
            <section className={`layer layer--usage${verdict ? ` is-${verdict}` : ''}`} aria-label="The usage">
              <h3 className="layer__h">
                The usage
                {verdict && <span className={`layer__verdict is-${verdict}`}>{VERDICT[verdict]}</span>}
              </h3>
              {u ? <Why notes={u.notes} /> : <p className="layer__none">No usage read for this market or player.</p>}
            </section>
          )}
        </div>

        <div className="bcard__acts">
          <button type="button" className={`btn btn--s ${on ? 'btn--quiet' : 'btn--lime'}`} onClick={() => toggleLeg(p)} aria-pressed={on}>
            {on ? 'On your slip' : 'Add to slip'}
          </button>
          <Link to={sp(sport, `/prop/${encodeURIComponent(p.id)}`)} className="btn btn--quiet btn--s">
            Open the prop
          </Link>
        </div>
      </div>
    </article>
  )
}

/** For and against, in the board's marks: + for, − against, a dot for a plain fact. */
function Why({ notes, fallback = null }) {
  const list = (notes || []).filter((x) => x?.text).slice(0, 4)
  if (!list.length) return fallback ? <p className="layer__none">{fallback}</p> : <p className="layer__none">Nothing stands out either way.</p>
  return (
    <ul className="pick-nudge__why layer__why">
      {list.map((x, i) => (
        <li key={i} className={x.tone === 'for' ? 'is-for' : x.tone === 'against' ? 'is-against' : 'is-info'}>
          <span className="pick-nudge__mark" aria-hidden="true">
            {x.tone === 'for' ? '+' : x.tone === 'against' ? '−' : '•'}
          </span>
          <span>
            <span className="sr-only">{x.tone === 'for' ? 'For it: ' : x.tone === 'against' ? 'Against it: ' : ''}</span>
            {x.text}
          </span>
        </li>
      ))}
    </ul>
  )
}
