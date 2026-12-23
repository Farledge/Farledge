/**
 * Zero-dependency RFC 4180-style delimited text parser for CSV and TSV.
 *
 * Supports quoted fields, doubled quotes (`""`), delimiters and line breaks
 * inside quoted fields, `\r\n` / `\n` / `\r` row endings, trailing newlines,
 * and normalizes uneven rows to a rectangle by padding missing cells with `''`.
 */
export function parseDelimited(text: string, delimiter: ',' | '\t'): string[][] {
  if (text.length === 0) return []
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  if (input.length === 0) return []

  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let recordStarted = false
  let index = 0

  while (index < input.length) {
    const ch = input[index]

    if (inQuotes) {
      if (ch === '"') {
        if (input[index + 1] === '"') {
          field += '"'
          index += 2
          continue
        }
        inQuotes = false
        index += 1
        continue
      }
      field += ch
      index += 1
      continue
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true
      recordStarted = true
      index += 1
      continue
    }

    if (ch === delimiter) {
      row.push(field)
      field = ''
      recordStarted = true
      index += 1
      continue
    }

    if (ch === '\r' || ch === '\n') {
      if (recordStarted || row.length > 0 || field.length > 0) {
        row.push(field)
        rows.push(row)
        row = []
        field = ''
        recordStarted = false
      }
      if (ch === '\r' && input[index + 1] === '\n') index += 2
      else index += 1
      continue
    }

    field += ch
    recordStarted = true
    index += 1
  }

  // A trailing newline leaves no pending record; otherwise finish the last row.
  if (inQuotes || recordStarted || row.length > 0 || field.length > 0) {
    row.push(field)
    rows.push(row)
  }

  if (rows.length === 0) return []

  let width = 0
  for (const current of rows) {
    if (current.length > width) width = current.length
  }
  for (const current of rows) {
    while (current.length < width) current.push('')
  }
  return rows
}
