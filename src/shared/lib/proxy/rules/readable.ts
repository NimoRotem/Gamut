/**
 * Makes a request readable for the model that judges a prompt rule. It knows
 * base64 and nothing else: no vendor's fields, no message format. Wherever a
 * string holds base64 (or base64url) that decodes to text, the text takes its
 * place, again inside the decoded text. Long base64 that is not text (a PDF,
 * an image) is replaced by a note of its size.
 *
 * Models read plain base64 well but not base64 inside base64, which is how an
 * email with an encoded part or attachment is sent.
 */

/** Base64 in base64 in base64: a file in an email in a JSON field, and one to spare. */
const MAX_DEPTH = 3
/** Shorter runs are words and ids. */
const MIN_RUN_CHARS = 24
/** Shorter runs that are not text stay as they are: ids, hashes, signatures. */
const MIN_BINARY_CHARS = 1024

// 1: in the standard alphabet. 2: only in base64url. 0: in neither.
const ALPHABET = new Uint8Array(128)
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/') ALPHABET[c.charCodeAt(0)] = 1
for (const c of '-_') ALPHABET[c.charCodeAt(0)] = 2

function alphabetAt(s: string, i: number): number {
  const code = s.charCodeAt(i) // NaN past the end
  return code < 128 ? ALPHABET[code] : 0
}

/**
 * The end of the base64 that starts at `start`. It may be wrapped over lines,
 * all as long as the first but the last one. Each character is looked at a
 * bounded number of times, whatever the input.
 */
function runEnd(s: string, start: number): number {
  let i = start
  let standard = true
  for (let kind = alphabetAt(s, i); kind !== 0; kind = alphabetAt(s, ++i)) standard &&= kind === 1
  const width = i - start
  if (standard && width >= MIN_RUN_CHARS) {
    for (;;) {
      const line = s.startsWith('\r\n', i) ? i + 2 : s.startsWith('\n', i) ? i + 1 : -1
      if (line === -1) break
      let end = line
      while (end - line <= width && alphabetAt(s, end) === 1) end++
      // Base64 fills its line. A longer line, or one with anything else on it, is not part of this run.
      if (end === line || end - line > width || (end < s.length && !'=\r\n'.includes(s[end]))) break
      i = end
      if (end - line < width) break
    }
  }
  for (let padding = 0; padding < 2 && s[i] === '='; padding++) i++
  return i
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
// Any control character but tab, newline and carriage return.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

function textOf(bytes: Uint8Array): string | null {
  try {
    const text = utf8.decode(bytes)
    return CONTROL.test(text) ? null : text
  } catch {
    return null
  }
}

export interface Readable {
  value: unknown
  /** Bytes of binary content replaced by a note. */
  hiddenBytes: number
}

export function makeReadable(input: unknown): Readable {
  let hiddenBytes = 0

  function decodeString(s: string, depth: number): string {
    if (depth === MAX_DEPTH || s.length < MIN_RUN_CHARS) return s
    const out: string[] = []
    let copied = 0
    for (let i = 0; i < s.length;) {
      if (alphabetAt(s, i) === 0) {
        i++
        continue
      }
      const start = i
      i = runEnd(s, start)
      if (i - start < MIN_RUN_CHARS) continue
      // Buffer reads both alphabets and skips line breaks.
      const bytes = Buffer.from(s.slice(start, i), 'base64')
      const text = textOf(bytes)
      if (text === null && i - start < MIN_BINARY_CHARS) continue
      out.push(s.slice(copied, start))
      if (text !== null) {
        out.push(decodeString(text, depth + 1))
      } else {
        hiddenBytes += bytes.length
        out.push(`[${bytes.length} bytes of binary content not shown]`)
      }
      copied = i
    }
    if (copied === 0) return s
    out.push(s.slice(copied))
    return out.join('')
  }

  function walk(value: unknown): unknown {
    if (typeof value === 'string') return decodeString(value, 0)
    if (Array.isArray(value)) return value.map(walk)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]))
    return value
  }

  return { value: walk(input), hiddenBytes }
}
