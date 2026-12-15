import { describe, expect, it } from 'vitest'
import { markdownToHtml, markdownToPlainText } from './markdown-render'

const YAML_FIRST = '```yaml\n  server:\n    port: 8080\n    hosts:\n      - a\n```\n\nThanks'

describe('markdownToPlainText', () => {
  it('leaves a body without Markdown reading the same', () => {
    const body = 'Hi Sam,\n\nHere is the update you asked for.\nIt costs 5 & ships when a < b.\n\nBest,\nYour agent'
    expect(markdownToPlainText(body).text).toBe(body)
  })

  it('keeps every link address', () => {
    const { text } = markdownToPlainText('Read [the docs](https://example.com/docs), <https://example.com/raw> or [mail](mailto:help@example.com) ![chart](https://example.com/c.png)')
    expect(text).toBe('Read the docs (https://example.com/docs), https://example.com/raw or mail (mailto:help@example.com) chart (https://example.com/c.png)')
  })

  it('keeps the indentation of a code block, including one that opens the body', () => {
    expect(markdownToPlainText(YAML_FIRST).text).toBe('  server:\n    port: 8080\n    hosts:\n      - a\n\nThanks')
    expect(markdownToPlainText('Config:\n\n    key:\n      nested: 1').text).toBe('Config:\n\nkey:\n  nested: 1')
  })

  it('keeps the indentation of unfenced lines', () => {
    expect(markdownToPlainText('server:\n  port: 8080\n    deep: 1').text).toBe('server:\n  port: 8080\n    deep: 1')
  })

  it('keeps continuation lines of a list item under its text, as in YAML that starts with a dash', () => {
    expect(markdownToPlainText('- name: web\n  port: 8080\n- name: db\n  port: 5432').text).toBe('• name: web\n  port: 8080\n• name: db\n  port: 5432')
    expect(markdownToPlainText('- a\n\n  para\n- b').text).toBe('• a\n\n  para\n• b')
    expect(markdownToPlainText('- a\n  ```\n  x:\n    y\n  ```').text).toBe('• a\n  x:\n    y')
    expect(markdownToPlainText('- top\n  - name: web\n    port: 8080').text).toBe('• top\n  • name: web\n    port: 8080')
  })

  it('moves decorations with the indent it adds', () => {
    const { text, decorations } = markdownToPlainText('10. **name**: web\n    *port*: 8080')
    expect(text).toBe('10. name: web\n    port: 8080')
    expect(decorations.map(d => [d.type, text.slice(d.range.start, d.range.start + d.range.length)])).toEqual([['bold', 'name'], ['italic', 'port']])
  })
})

describe('markdownToHtml', () => {
  it('keeps line breaks and escapes text', () => {
    expect(markdownToHtml('Here is the update.\nIt costs 5 & ships when a < b.')).toBe('<p>Here is the update.<br>It costs 5 &amp; ships when a &lt; b.</p>\n')
  })

  it('keeps the indentation of code blocks and unfenced lines', () => {
    expect(markdownToHtml(YAML_FIRST)).toContain('>  server:\n    port: 8080\n    hosts:\n      - a\n</code></pre>')
    expect(markdownToHtml('server:\n  port: 8080\n    deep: 1')).toBe('<p>server:<br>&nbsp;&nbsp;port: 8080<br>&nbsp;&nbsp;&nbsp;&nbsp;deep: 1</p>\n')
  })

  it('styles code in a fenced block with a language', () => {
    expect(markdownToHtml('```yaml\na: 1\n```')).toMatch(/<code style="font-family:ui-monospace[^"]*" class="language-yaml">/)
  })

  it('renders lists, tasks and tables without form inputs', () => {
    const html = markdownToHtml('1. One\n\n- [x] done\n\n| Name | Count |\n| --- | --- |\n| Apples | 3 |')
    expect(html).toContain('<ol>')
    expect(html).toContain('☑ done')
    expect(html).toContain('<td style="border:1px solid #d0d7de')
    expect(html).not.toContain('<input')
  })

  it('cannot add scripts, styles, event handlers or remote images', () => {
    const html = markdownToHtml('<script>alert(1)</script>\n\nHi <style>p{}</style> <img src="https://evil.test/a.png"> <b onclick="x">b</b> ![pixel](https://evil.test/p.png) [bad](javascript:alert(1)) ![](data:image/png;base64,AA)')
    expect(html).not.toMatch(/<(?:script|style|img|b)\b/i)
    expect(html).not.toMatch(/javascript:|data:image/i)
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('<a href="https://evil.test/p.png" style="color:#0969da">pixel</a>')
  })

  it('gives the same output for the same input', () => {
    const body = '# Title\n\n- a\n- b'
    expect(markdownToHtml(body)).toBe(markdownToHtml(body))
  })
})
