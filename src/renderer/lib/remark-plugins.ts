import type { PluggableList } from 'unified'
import remarkGfm from 'remark-gfm'
import { remarkInlineOnly } from './remark-inline-only'
import { remarkTrimAutolinkLiteral } from './remark-trim-autolink-literal'

// One stable reference for every agent-prose <ReactMarkdown>: memoized blocks
// bail on identity, so callers must not build a fresh array per render.
export const REMARK_PLUGINS: PluggableList = [remarkGfm, remarkTrimAutolinkLiteral]

// For one line of agent text in a compact card. A single tilde stays text
// there: `~5 min` is far likelier than a struck-out word.
export const INLINE_REMARK_PLUGINS: PluggableList = [[remarkGfm, { singleTilde: false }], remarkTrimAutolinkLiteral, remarkInlineOnly]
