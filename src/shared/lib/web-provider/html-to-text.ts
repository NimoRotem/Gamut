// Elements whose content is not page text.
const DROPPED = new Set(['script', 'style', 'noscript', 'template', 'svg', 'title'])
// Elements that do not end the line they are in. Every other one does.
const INLINE = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'img', 'ins', 'kbd',
  'label', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr',
])
const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', rarr: '→', larr: '←', times: '×', copy: '©',
}

function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (whole, hex, dec, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? whole
    const code = hex ? parseInt(hex, 16) : Number(dec)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

/** True when the text is a whole HTML document, as opposed to text that mentions HTML. */
export function isHtmlDocument(text: string): boolean {
  let at = /^\s*(?:<\?xml[^>]*>)?\s*/.exec(text)?.[0].length ?? 0
  // Comments can come before the doctype: some site generators sign the page there.
  while (text.startsWith('<!--', at)) {
    const end = text.indexOf('-->', at + 4)
    if (end === -1) return false
    at = end + 3
    while (/\s/.test(text.charAt(at))) at++
  }
  return /^<(?:!doctype\s+html|html)[\s>]/i.test(text.slice(at, at + 64))
}

/**
 * The readable text of an HTML document: headings and list items marked as in markdown, `pre` kept as
 * written, everything else as plain lines. For a vendor that now and then returns a page's source in
 * place of its text. The result is read by an agent, never rendered, so this is not a sanitizer. The
 * page is untrusted and can be large, so every step is linear in its length.
 */
export function htmlToText(html: string): string {
  const parts: string[] = []
  let afterSpace = true // the output so far ends in whitespace, so the next text needs no leading space
  let preDepth = 0
  const emit = (text: string) => {
    if (!text) return
    parts.push(text)
    afterSpace = /\s$/.test(text.slice(-1))
  }
  const addText = (raw: string) => {
    if (preDepth > 0) return emit(decodeEntities(raw))
    const text = raw.replace(/\s+/g, ' ')
    emit(decodeEntities(afterSpace && text.startsWith(' ') ? text.slice(1) : text))
  }

  let at = 0
  while (at < html.length) {
    const open = html.indexOf('<', at)
    if (open === -1) {
      addText(html.slice(at))
      break
    }
    addText(html.slice(at, open))

    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4)
      at = end === -1 ? html.length : end + 3
      continue
    }
    const tag = /^<(\/?)([a-z][a-z0-9-]*)/i.exec(html.slice(open, open + 64))
    if (!tag && !/^<[!?/]/.test(html.slice(open, open + 2))) {
      addText('<') // a bare "<" in text
      at = open + 1
      continue
    }
    const close = html.indexOf('>', open)
    if (close === -1) break
    at = close + 1
    if (!tag) continue // a doctype or another declaration

    const isEnd = tag[1] === '/'
    const name = tag[2].toLowerCase()
    if (DROPPED.has(name)) {
      if (isEnd || html[close - 1] === '/') continue
      const endTag = new RegExp(`</${name}`, 'gi')
      endTag.lastIndex = at
      const end = endTag.exec(html) ? html.indexOf('>', endTag.lastIndex) : -1
      at = end === -1 ? html.length : end + 1
      continue
    }
    if (name === 'pre') preDepth = Math.max(0, preDepth + (isEnd ? -1 : 1))
    if (INLINE.has(name)) continue
    if (name === 'td' || name === 'th') emit(afterSpace ? '' : ' ')
    else if (name === 'br' || name === 'tr') emit(isEnd ? '' : '\n')
    else if (name === 'li') emit(isEnd ? '' : '\n- ')
    else if (/^h[1-6]$/.test(name)) emit(isEnd ? '\n\n' : `\n\n${'#'.repeat(Number(name[1]))} `)
    else emit('\n\n')
  }

  return parts.join('')
    .split('\n').map((line) => line.trimEnd()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
