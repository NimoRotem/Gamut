import { Marked, type Token, type Tokens } from 'marked'

export interface TextDecoration {
  type: 'bold' | 'italic' | 'strikethrough'
  range: { start: number; length: number }
}

// ── Markdown → plain text ───────────────────────────────────────────────

const textMarked = new Marked({ async: false, gfm: true })
const isList = (token: Token): token is Tokens.List => token.type === 'list'
const isTable = (token: Token): token is Tokens.Table => token.type === 'table'
/** Past about one phone line, an item wraps to the bubble's left edge, so its list needs a blank line between items to read. */
const LONG_LIST_ITEM = 50

/**
 * Markdown as plain text, with bold, italic and strikethrough as decorations
 * over ranges of that text (UTF-16 offsets). Link addresses stay in the text.
 * With `previews`, https links leave the text for `links` instead.
 */
export function markdownToPlainText(md: string, { previews = false } = {}): { text: string; decorations: TextDecoration[]; links: string[] } {
  let text = ''
  const decorations: TextDecoration[] = []
  const links: string[] = []

  const styled = (type: TextDecoration['type'], tokens: Token[]) => {
    const start = text.length
    inline(tokens)
    if (text.slice(start).trim()) decorations.push({ type, range: { start, length: text.length - start } })
  }

  const inline = (tokens: Token[]) => {
    for (const token of tokens) {
      switch (token.type) {
        case 'strong': styled('bold', token.tokens ?? []); break
        case 'em': styled('italic', token.tokens ?? []); break
        case 'del': styled('strikethrough', token.tokens ?? []); break
        case 'link': {
          const bare = token.autolink || token.href === token.text
          if (previews && /^https:\/\//i.test(token.href)) {
            if (!links.includes(token.href)) links.push(token.href)
            if (!bare) inline(token.tokens ?? [])
            break
          }
          inline(token.tokens ?? [])
          if (!bare) text += ` (${token.href})`
          break
        }
        case 'image': text += token.text ? `${token.text} (${token.href})` : token.href; break
        case 'checkbox': text += token.checked ? '☑ ' : '☐ '; break
        case 'br': text += '\n'; break
        case 'text': if (token.tokens) inline(token.tokens); else text += token.text; break
        case 'codespan':
        case 'escape':
        case 'html': text += token.text; break
        default: text += token.raw
      }
    }
  }

  const blocks = (tokens: Token[], indent: string) => {
    let first = true
    const startBlock = () => { if (!first) text += '\n\n'; first = false }
    for (const token of tokens) {
      const before = text.length
      const wasFirst: boolean = first
      switch (token.type) {
        case 'space':
        case 'hr':
        case 'def': break
        case 'paragraph':
        case 'text': startBlock(); inline(token.tokens ?? [token]); break
        case 'heading': startBlock(); styled('bold', token.tokens ?? []); break
        case 'code': startBlock(); text += token.text; break
        case 'blockquote': startBlock(); blocks(token.tokens ?? [], indent); break
        default:
          startBlock()
          if (isList(token)) list(token, indent)
          else if (isTable(token)) {
            for (const [i, row] of [token.header, ...token.rows].entries()) {
              if (i > 0) text += '\n'
              row.forEach((cell, j) => { if (j > 0) text += ' · '; inline(cell.tokens) })
            }
          } else text += token.raw.trim()
      }
      // A block that was only a moved-out link leaves no empty paragraph behind.
      if (previews && !text.slice(before).trim()) { text = text.slice(0, before); first = wasFirst }
    }
  }

  // Lines after the first in a list item start under its text, as written; decorations move with them.
  const hang = (from: number, pad: string) => {
    const breaks = [...text.slice(from).matchAll(/\n(?=[^\n])/g)].map(m => from + m.index + 1)
    if (!breaks.length) return
    const shift = (at: number, inclusive: boolean) => at + breaks.filter(b => inclusive ? b <= at : b < at).length * pad.length
    for (const d of decorations) {
      const start = shift(d.range.start, true)
      d.range = { start, length: shift(d.range.start + d.range.length, false) - start }
    }
    text = text.slice(0, from) + text.slice(from).replace(/\n(?=[^\n])/g, '\n' + pad)
  }

  const list = (token: Tokens.List, indent: string) => {
    // An item's own line as shown: nested lists below it and link addresses inside it don't count.
    const shownLength = (item: Tokens.ListItem) => item.text.split('\n')[0].replace(/\]\([^)]*\)/g, ']').length
    const gap = token.items.some(item => shownLength(item) > LONG_LIST_ITEM) ? '\n\n' : '\n'
    let shown = 0
    for (const item of token.items) {
      const before = text.length
      if (shown > 0) text += gap
      const lineStart = text.length
      text += indent + (token.ordered ? `${Number(token.start) + shown}. ` : '• ')
      const content = text.length
      item.tokens.forEach((child, j) => {
        if (isList(child)) { text += '\n'; list(child, indent + '  ') }
        else if (child.type === 'checkbox') inline([child])
        else {
          const from = text.length
          if (j > 0 && item.tokens[j - 1].type !== 'checkbox') text += '\n'
          blocks([child], indent)
          hang(from, ' '.repeat(content - lineStart))
        }
      })
      // A nested list or paragraph left empty by moved-out links leaves no blank line in the item.
      if (previews) text = text.slice(0, content) + text.slice(content).replace(/\n+$/, '')
      if (!previews || text.slice(content).trim()) shown++
      else text = text.slice(0, before)
    }
  }

  blocks(textMarked.lexer(md), '')
  return { text, decorations, links }
}

// ── Markdown → HTML ─────────────────────────────────────────────────────

const SAFE_HREF = /^(?:https?:|mailto:)/i
const LINK_STYLE = 'color:#0969da'
const CELL = 'border:1px solid #d0d7de;padding:6px 10px;text-align:left;vertical-align:top'
const CODE_FONT = 'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px'

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

const htmlMarked = new Marked({ async: false, gfm: true, breaks: true })
// Raw HTML is shown as text and images become links, so a body can't add scripts, styles or remote images.
htmlMarked.use({
  renderer: {
    html({ text }) { return escapeHtml(text) },
    checkbox({ checked }) { return checked ? '☑ ' : '☐ ' },
    // A kept line break also keeps the next line's indent, which HTML would otherwise collapse.
    br({ raw }) { return '<br>' + raw.replace(/^[^\n]*\n/, '').replace(/\t/g, '    ').replace(/ /g, '&nbsp;') },
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens)
      return SAFE_HREF.test(href) ? `<a href="${escapeHtml(href)}" style="${LINK_STYLE}">${label}</a>` : label
    },
    image({ href, text }) {
      return SAFE_HREF.test(href) ? `<a href="${escapeHtml(href)}" style="${LINK_STYLE}">${escapeHtml(text || href)}</a>` : escapeHtml(text)
    },
    heading({ tokens, depth }) {
      const size = [22, 19, 17, 15, 14, 14][depth - 1]
      return `<h${depth} style="font-size:${size}px;line-height:1.3;margin:20px 0 8px">${this.parser.parseInline(tokens)}</h${depth}>\n`
    },
  },
})

/**
 * Markdown as sanitized HTML with inline styles, for clients that drop `<style>` (email).
 * Pure JS with no DOM, so it runs on Node, Electron and Workers.
 */
export function markdownToHtml(md: string): string {
  return (htmlMarked.parse(md) as string)
    .replace(/<table>/g, '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:12px 0">')
    .replace(/<th(?=[ >])/g, `<th style="${CELL};background:#f6f8fa"`)
    .replace(/<td(?=[ >])/g, `<td style="${CELL}"`)
    .replace(/<pre>/g, `<pre style="background:#f6f8fa;border-radius:6px;padding:10px 12px;overflow:auto;${CODE_FONT}">`)
    .replace(/<code(?=[ >])/g, `<code style="${CODE_FONT}"`)
    .replace(/<blockquote>/g, '<blockquote style="margin:12px 0;padding:0 12px;border-left:3px solid #d0d7de;color:#57606a">')
}
