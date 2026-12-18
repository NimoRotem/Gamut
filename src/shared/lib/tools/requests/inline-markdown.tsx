import { Fragment, type ReactNode } from 'react'
import type { Components } from 'react-markdown'
import { Markdown } from '@renderer/components/ui/markdown'

/** Code set off inside a card's own text. Each wrapped line keeps its own chip. */
export function TitleCode({ children }: { children?: ReactNode }) {
  return <code className="rounded bg-muted px-1 py-px font-mono text-[0.9em] [box-decoration-break:clone] [-webkit-box-decoration-break:clone] whitespace-pre-wrap">{children}</code>
}

const Unwrapped = ({ children }: { children?: ReactNode }) => <>{children}</>

/** Markdown drawn inside a line of card text: no paragraph or block wrappers, code as a chip. */
export const INLINE_MARKDOWN_COMPONENTS: Components = {
  p: Unwrapped,
  pre: Unwrapped,
  code: TitleCode,
}

// A link that cannot be followed still says where it points. A bare URL already does.
const InertLink: Components['a'] = ({ children, href, node }) => {
  const [text] = node?.children ?? []
  const isBareUrl = node?.children.length === 1 && text.type === 'text' && !!href?.endsWith(text.value)
  return <>{children}{href && !isBareUrl ? ` (${href})` : null}</>
}

const INERT_LINK_COMPONENTS: Components = { ...INLINE_MARKDOWN_COMPONENTS, a: InertLink }

interface InlineMarkdownProps {
  children: string
  /** Show links as text, with no anchor: for text inside a control that a click already activates. */
  inertLinks?: boolean
}

/**
 * Agent-written card text (a question, an option) with its inline Markdown
 * drawn: code, bold, italic, links and bare URLs. Text that is not Markdown
 * shows exactly as written.
 *
 * Each line is parsed alone and the line breaks are put back as written, so
 * the caller's `whitespace-pre-line` keeps showing them. One parse of the whole
 * text would fold a blank line into a paragraph gap and lose it.
 */
export function InlineMarkdown({ children, inertLinks }: InlineMarkdownProps) {
  // Tool input reaches the cards unchecked, so a model can send a question
  // with no text or a number for a label. Those drew as React draws them.
  if (typeof children !== 'string') return children
  const components = inertLinks ? INERT_LINK_COMPONENTS : INLINE_MARKDOWN_COMPONENTS
  return children.split('\n').map((line, index) => (
    <Fragment key={index}>
      {index > 0 && '\n'}
      {line.trim() !== '' && <Markdown inline components={components}>{line}</Markdown>}
    </Fragment>
  ))
}
