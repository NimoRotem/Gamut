import { describe, expect, it } from 'vitest'
import { htmlToText, isHtmlDocument } from './html-to-text'

describe('isHtmlDocument', () => {
  it.each([
    '<!DOCTYPE html>\n<html>', '  <html lang="en">', '<!doctype HTML PUBLIC "x">', '<?xml version="1.0"?>\n<!DOCTYPE html>', '<HTML>',
    '<!-- Built by a site generator -->\n<!DOCTYPE html>', '<?xml version="1.0"?><!-- a --> <!--b--><html>',
  ])('recognizes %j', (text) => expect(isHtmlDocument(text)).toBe(true))

  it.each([
    '# HTML\n\nA page starts with `<!DOCTYPE html>`.', '<htmlx>', '<p>fragment</p>', '', 'plain text',
    '<!-- markdownlint-disable -->\n# README', '<!-- unclosed <html>',
  ])('leaves %j alone', (text) => expect(isHtmlDocument(text)).toBe(false))

  it('stays fast on text that opens with many comments', () => {
    const started = performance.now()
    expect(isHtmlDocument(`${'<!--a-->'.repeat(200_000)}x`)).toBe(false)
    expect(isHtmlDocument(`${'<!--'.repeat(200_000)}`)).toBe(false)
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})

describe('htmlToText', () => {
  it('keeps the text and its structure', () => {
    expect(htmlToText(`<!DOCTYPE html>
      <html><head><title>Not body text</title><style>p { color: red }</style></head>
      <body><!-- a > comment -->
        <h2>Write-Ahead   Logging</h2>
        <p>Readers do <b>not</b> block
        writers.<br>Nor the reverse.</p>
        <ul><li>One</li><li>Two <a href="/x">link</a></li></ul>
        <table><tr><th>Mode</th><th>Speed</th></tr><tr><td>WAL</td><td>Fast</td></tr></table>
        <script>if (a < b) { alert("</p>") }</script><svg><path d="M0"/></svg>
      </body></html>`)).toBe([
      '## Write-Ahead Logging', '', 'Readers do not block writers.', 'Nor the reverse.', '', '- One', '- Two link', '',
      'Mode Speed', 'WAL Fast',
    ].join('\n'))
  })

  it('keeps preformatted text as written', () => {
    expect(htmlToText('<html><pre>if x:\n    run()\n\n\tdone &lt;b&gt;</pre> after')).toBe('if x:\n    run()\n\n\tdone <b>\n\nafter')
  })

  it('decodes entities once and leaves unknown ones', () => {
    expect(htmlToText('<html>&amp;lt; &#39;a&#39; &#x2014; &nbsp;b &bogus; &#1114112; R&D')).toBe("&lt; 'a' —  b &bogus; &#1114112; R&D")
  })

  it.each([
    ['a bare <', '<html>1 < 2 and a<b>c</b>', '1 < 2 and ac'],
    ['an unclosed comment', '<html>a<!-- b', 'a'],
    ['an unclosed script', '<html>a<script>b', 'a'],
    ['an unclosed tag', '<html>a<p b', 'a'],
  ])('copes with %s', (_name, html, text) => expect(htmlToText(html)).toBe(text))

  // None of these would finish in time if a step were quadratic.
  it.each([
    ['spaces in pre', `<html><pre>${' '.repeat(2_000_000)}x`],
    ['end tags that never close', `<html><script>${'</script'.repeat(250_000)}`],
    ['bare <', `<html>${'<'.repeat(500_000)}`],
    ['nested tags', `<html>${'<p>a'.repeat(400_000)}`],
  ])('stays fast on a large page of %s', (_name, html) => {
    const started = performance.now()
    htmlToText(html)
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})
