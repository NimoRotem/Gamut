// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { InlineMarkdown } from './inline-markdown'

// Text agents really write into question cards that is not Markdown, though
// each line starts or reads like a block construct or an emphasis run.
const PLAIN_TEXT_THAT_LOOKS_LIKE_MARKDOWN = [
  'Cron 0 3 * * *',
  'Cron 0 */6 * * *',
  '* * *',
  '3. Third option',
  '- none',
  '+ one more',
  '#1 priority',
  '# of retries',
  '> 10 items',
  'snake_case_name',
  '---',
  '===',
  '```',
  '| a | b |',
  'Use the <b> tag',
  '~5 minutes',
]

/** Elements only block or emphasis Markdown would add. */
const MARKDOWN_ONLY_ELEMENTS = 'em, strong, del, ul, ol, li, hr, h1, h2, h3, h4, h5, h6, blockquote, pre, table, p, img, b'

function renderInline(text: string, inertLinks = false) {
  return render(<div data-testid="host"><InlineMarkdown inertLinks={inertLinks}>{text}</InlineMarkdown></div>)
}

describe('InlineMarkdown', () => {
  it('draws inline code, bold, italic and a Markdown link as elements', () => {
    renderInline('Run `npm test` on **every** push, *not* nightly. See [the docs](https://example.com/docs).')
    const host = screen.getByTestId('host')
    expect(host.querySelector('code')?.textContent).toBe('npm test')
    expect(host.querySelector('strong')?.textContent).toBe('every')
    expect(host.querySelector('em')?.textContent).toBe('not')
    const link = screen.getByRole('link', { name: 'the docs' })
    expect(link).toHaveAttribute('href', 'https://example.com/docs')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(host.textContent).toBe('Run npm test on every push, not nightly. See the docs.')
    expect(host.querySelector('p')).toBeNull()
  })

  it('links a bare URL and leaves the sentence end out of it', () => {
    renderInline('Open https://example.com/a_b?x=1.')
    expect(screen.getByRole('link', { name: 'https://example.com/a_b?x=1' })).toHaveAttribute('href', 'https://example.com/a_b?x=1')
    expect(screen.getByTestId('host').textContent).toBe('Open https://example.com/a_b?x=1.')
  })

  it.each(PLAIN_TEXT_THAT_LOOKS_LIKE_MARKDOWN)('shows %j exactly as written', (text) => {
    renderInline(text)
    const host = screen.getByTestId('host')
    expect(host.textContent).toBe(text)
    expect(host.querySelector(MARKDOWN_ONLY_ELEMENTS)).toBeNull()
    expect(host.children).toHaveLength(0)
  })

  it('keeps a line shaped like a link definition or indented code visible', () => {
    renderInline('[docs]: https://example.com\n    indented four spaces')
    const host = screen.getByTestId('host')
    // Leading spaces go, as they do on screen: the cards collapse them anyway.
    expect(host.textContent).toBe('[docs]: https://example.com\nindented four spaces')
    expect(host.querySelector('pre, code')).toBeNull()
  })

  it('keeps every line break, blank lines included', () => {
    const text = 'First line\n\n- none\n3. Third option\n\n\nLast `line`'
    renderInline(text)
    const host = screen.getByTestId('host')
    expect(host.textContent).toBe('First line\n\n- none\n3. Third option\n\n\nLast line')
    expect(host.querySelector('br, ul, ol, li, p')).toBeNull()
    expect(host.querySelector('code')?.textContent).toBe('line')
  })

  it('never renders raw HTML or loads an image', () => {
    renderInline('<img src="https://example.com/x.png" onerror="alert(1)"> and ![chart](https://example.com/chart.png)')
    const host = screen.getByTestId('host')
    expect(host.querySelector('img')).toBeNull()
    expect(host.textContent).toContain('<img src="https://example.com/x.png" onerror="alert(1)">')
  })

  it('drops a link with a script URL and keeps its text', () => {
    renderInline('[click](javascript:alert(1))')
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByTestId('host').textContent).toContain('click')
  })

  it('with inert links, shows a link as its text and where it points, with no anchor', () => {
    renderInline('See [the docs](https://example.com/docs) or https://example.com/help for `more`', true)
    const host = screen.getByTestId('host')
    expect(host.querySelector('a')).toBeNull()
    expect(host.textContent).toBe('See the docs (https://example.com/docs) or https://example.com/help for more')
    expect(host.querySelector('code')?.textContent).toBe('more')
  })
})
