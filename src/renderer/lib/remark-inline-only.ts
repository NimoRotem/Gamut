import type { Processor } from 'unified'

// Everything that turns a line into something other than a run of text.
// Unwrapping the block afterwards is not enough: a list item, a heading or a
// quote has already eaten its marker by then, so `3. Third option` would show
// as `Third option` and `Cron 0 3 * * *` as a list or a rule.
const BLOCK_CONSTRUCTS = [
  'list',
  'blockQuote',
  'headingAtx',
  'setextUnderline',
  'thematicBreak',
  'codeIndented',
  'codeFenced',
  'definition',
  'table',
  'gfmFootnoteDefinition',
]

// react-markdown drops raw HTML, so an inline tag would vanish from the text
// instead of showing as written. An image would load a remote file into a
// compact card; without the construct it reads as `!` and a link.
const DROPPED_OR_LOADED_CONSTRUCTS = ['htmlFlow', 'htmlText', 'labelStartImage']

/**
 * Parse inline Markdown only (code, emphasis, links): every block construct is
 * switched off in the tokenizer, so text that merely starts like a list, a
 * heading, a quote or a rule stays the text the author wrote.
 */
export function remarkInlineOnly(this: Processor): void {
  const data = this.data()
  const micromarkExtensions = data.micromarkExtensions ?? (data.micromarkExtensions = [])
  micromarkExtensions.push({ disable: { null: [...BLOCK_CONSTRUCTS, ...DROPPED_OR_LOADED_CONSTRUCTS] } })
}
