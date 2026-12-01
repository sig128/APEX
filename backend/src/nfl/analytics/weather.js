// What the weather does to a prop (NFL). Wind is the one that matters most: past about 15 mph
// passing gets shorter and less accurate and kicks miss more, and teams lean on the run. Heavy
// rain and snow push the same way, less. A dome takes weather out of it.
//
// The sizes are deliberately modest (a few percent off the projection, never more than 15%):
// the forecast is a forecast, and books move their lines on the same news.

const PASS_YARDS = new Set(['passYds', 'longPass', 'recYds', 'longRec'])
// how much each kind of prop moves at each level (1: 15-19 mph wind or a rainy/snowy game, 2:
// 20-24 mph or heavy snow, 3: 25 mph or more); positive is up
const EFFECT = {
  yards: [0, -0.04, -0.08, -0.12],
  passRush: [0, -0.03, -0.06, -0.09],
  catches: [0, -0.02, -0.04, -0.06],
  passAtt: [0, -0.02, -0.04, -0.05],
  passTd: [0, -0.04, -0.07, -0.1],
  rushRec: [0, 0, -0.02, -0.03],
  kicking: [0, -0.05, -0.1, -0.15],
  rushAtt: [0, 0.02, 0.03, 0.04],
}
const KIND = (market) =>
  PASS_YARDS.has(market)
    ? 'yards'
    : market === 'passRushYds'
      ? 'passRush'
      : market === 'passCmp' || market === 'rec'
        ? 'catches'
        : market === 'passAtt'
          ? 'passAtt'
          : market === 'passTd'
            ? 'passTd'
            : market === 'rushRecYds'
              ? 'rushRec'
              : market === 'fgMade' || market === 'kickPts'
                ? 'kicking'
                : market === 'rushAtt'
                  ? 'rushAtt'
                  : null

/**
 * The forecast in a few facts: { indoor, wind, precip, snow, rain, cold, level (0-3), text }.
 * w: RotoWire's forecast ({ wind, precip, condition, dome, tempLow, tempHigh }); indoor: the
 * venue is a dome (ESPN's word for it, when RotoWire doesn't say).
 */
export function weatherRead(w, { indoor = null } = {}) {
  if (!w) return null
  const dome = w.dome === true || indoor === true
  const cond = String(w.condition || '').toLowerCase()
  const precip = Number.isFinite(w.precip) ? w.precip : null
  const snow = /snow|flurr|sleet|wintry/.test(cond)
  const rain = /rain|shower|storm|drizzle/.test(cond)
  const wind = Number.isFinite(w.wind) ? w.wind : null
  const lo = Number.isFinite(w.tempLow) ? w.tempLow : null
  const hi = Number.isFinite(w.tempHigh) ? w.tempHigh : null
  const temp = lo != null && hi != null ? Math.round((lo + hi) / 2) : (lo ?? hi)
  if (dome) return { indoor: true, wind: null, precip: null, snow: false, rain: false, temp: null, level: 0, text: 'Indoors' }
  const windLevel = wind == null ? 0 : wind >= 25 ? 3 : wind >= 20 ? 2 : wind >= 15 ? 1 : 0
  const wet = precip != null ? precip : snow || rain ? 50 : 0
  const wetLevel = snow && wet >= 60 ? 2 : (snow || rain) && wet >= 50 ? 1 : 0
  const level = Math.max(windLevel, wetLevel)
  const bits = []
  if (wind != null) bits.push(wind === 0 ? 'calm' : `wind ${Math.round(wind)} mph`)
  if (snow || rain) bits.push(`${precip != null ? `${Math.round(precip)}% chance of ` : ''}${snow ? 'snow' : 'rain'}`)
  else if (precip != null && precip >= 40) bits.push(`${Math.round(precip)}% chance of rain`)
  if (temp != null) bits.push(`${temp}°F`)
  return { indoor: false, wind, precip, snow, rain, temp, cold: temp != null && temp <= 25, level, text: bits.join(', ') }
}

/** The change to a prop's projection, as a fraction (−0.08 is 8% lower), or 0. */
export function weatherEffect(market, read) {
  if (!read || read.indoor || !read.level) return 0
  const k = KIND(market)
  return k ? EFFECT[k][read.level] || 0 : 0
}

/**
 * The note for the read: what the forecast is and which way it pushes this side. Null when the
 * weather doesn't touch this prop.
 */
export function weatherNote({ market, side, read, effect, oneSided = false }) {
  if (!read || read.indoor || !effect) return null
  const up = effect > 0
  // a lower projection helps unders and hurts overs (and yes-only bets)
  const helps = (side === 'u' && !oneSided) !== up
  const what = KIND(market) === 'kicking' ? 'kicking' : KIND(market) === 'rushAtt' ? 'the run game' : 'passing'
  const why = up ? 'teams tend to run more in it' : what === 'kicking' ? 'it makes kicks harder' : 'it cuts into passing'
  const fc = read.text ? `Forecast: ${read.text}` : 'Bad weather is forecast'
  return { key: 'weather', tone: helps ? 'for' : 'against', text: `${fc}. ${why[0].toUpperCase()}${why.slice(1)}, so the projection is ${Math.round(Math.abs(effect) * 100)}% ${up ? 'higher' : 'lower'}.`, weight: 2 + read.level }
}
