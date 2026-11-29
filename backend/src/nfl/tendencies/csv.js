// A small streaming CSV reader for nflverse's release files: quoted fields (play descriptions
// carry commas and quotes), only the columns asked for, one row at a time, so a season of
// play-by-play (tens of megabytes) is read without holding it all.

/**
 * Feeds CSV text in chunks; calls onRow(values) for each record with the wanted columns, in the
 * order of `want` (null where a column is missing from the file).
 */
export function createCsvReader(want, onRow) {
  let header = null
  let pick = null
  let field = ''
  let row = []
  let quoted = false
  // after a closing quote: a second quote is an escaped one
  let afterQuote = false

  function endRecord() {
    row.push(field)
    field = ''
    const r = row
    row = []
    if (r.length === 1 && r[0] === '') return
    if (!header) {
      header = r.map((h) => h.replace(/^﻿/, '').trim())
      pick = want.map((c) => header.indexOf(c))
      return
    }
    onRow(pick.map((i) => (i >= 0 && i < r.length ? r[i] : null)))
  }

  function push(text) {
    let start = 0
    const n = text.length
    for (let i = 0; i < n; i++) {
      const c = text.charCodeAt(i)
      if (quoted) {
        if (c === 34) {
          field += text.slice(start, i)
          start = i + 1
          quoted = false
          afterQuote = true
        }
        continue
      }
      if (afterQuote) {
        afterQuote = false
        if (c === 34) {
          // "" inside a quoted field: one quote, still quoted
          field += '"'
          start = i + 1
          quoted = true
          continue
        }
      }
      if (c === 34) {
        field += text.slice(start, i)
        start = i + 1
        quoted = true
      } else if (c === 44) {
        row.push(field + text.slice(start, i))
        field = ''
        start = i + 1
      } else if (c === 10 || c === 13) {
        field += text.slice(start, i)
        endRecord()
        // \r\n is one line end
        if (c === 13 && text.charCodeAt(i + 1) === 10) i++
        start = i + 1
      }
    }
    field += text.slice(start)
  }

  function end() {
    if (field !== '' || row.length) endRecord()
  }

  return { push, end, columns: () => header }
}

/** Every row of a CSV string (tests, small files). */
export function parseCsv(text, want) {
  const out = []
  const r = createCsvReader(want, (v) => out.push(v))
  r.push(text)
  r.end()
  return out
}

/** Reads a fetch() body (gzipped or not) through the reader. */
export async function readCsvStream(body, want, onRow, { gzip = false } = {}) {
  let stream = body
  if (gzip) stream = stream.pipeThrough(new DecompressionStream('gzip'))
  stream = stream.pipeThrough(new TextDecoderStream())
  const r = createCsvReader(want, onRow)
  for await (const chunk of stream) r.push(chunk)
  r.end()
  return r.columns()
}
