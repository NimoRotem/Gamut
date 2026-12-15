import { describe, expect, it } from 'vitest'
import { exaMcpPageError, parseExaMcpPage, parseExaMcpSearch } from './exa-mcp-response'

describe('parseExaMcpSearch', () => {
  it('reads results in the shape of a POST /search response', () => {
    const result = { url: 'https://example.com/a', title: 'A', publishedDate: '2026-06-01T00:00:00.000Z', highlights: ['x'], text: 'y' }
    expect(parseExaMcpSearch(JSON.stringify({ requestId: 'r', resolvedSearchType: '', results: [{ id: 'a', ...result }], searchTime: 1 })))
      .toEqual({ requestId: 'r', results: [result] })
  })

  it('fills in a title that was dropped for being empty', () => {
    expect(parseExaMcpSearch(JSON.stringify({ requestId: 'r', results: [{ url: 'https://example.com/a' }] })).results)
      .toEqual([{ url: 'https://example.com/a', title: null }])
  })

  it('reads a search that found nothing, which has no results field', () => {
    expect(parseExaMcpSearch('{"requestId":"r","resolvedSearchType":"","searchTime":484.6}').results).toEqual([])
  })

  it.each([
    ['prose', 'Title: A\nURL: https://example.com/a'],
    ['nothing', ''],
    ['JSON that is not a search response', '{"items":[]}'],
    ['a result without a URL', '{"requestId":"r","results":[{"title":"A"}]}'],
  ])('throws on %s rather than reporting no results', (_name, text) => {
    expect(() => parseExaMcpSearch(text)).toThrow()
  })
})

describe('parseExaMcpPage', () => {
  const URL_LINE = 'URL: https://example.com/a'

  it('splits the header from the page, which may itself look like a header', () => {
    expect(parseExaMcpPage(`# A | Example\n${URL_LINE}\nPublished: 2019-04-01\nAuthor: Jo Doe\n\n# A\nURL: https://other.test/\n\nBody`)).toEqual({
      url: 'https://example.com/a', title: 'A | Example', publishedDate: '2019-04-01', text: '# A\nURL: https://other.test/\n\nBody',
    })
  })

  it('reads a page with no title, date or author', () => {
    expect(parseExaMcpPage(`# (no title)\n${URL_LINE}\n\nBody`)).toEqual({ url: 'https://example.com/a', title: null, text: 'Body' })
  })

  it('reads a page with no text', () => {
    expect(parseExaMcpPage(`# A\n${URL_LINE}`)?.text).toBe('')
  })

  it('reports where a page was cut, without the note about a tool the agent does not have', () => {
    expect(parseExaMcpPage(`# A\n${URL_LINE}\n\nFirst part \n\n[Showing characters 0 to 39643. Call web_fetch_exa with this URL and offset=39643 to read more.]`))
      .toEqual({ url: 'https://example.com/a', title: 'A', text: 'First part ', cutAt: 39643 })
  })

  it('leaves the same words alone inside a page', () => {
    const text = 'See\n\n[Showing characters 0 to 5. Call web_fetch_exa with offset=5 to read more.]\n\nfor details'
    expect(parseExaMcpPage(`# A\n${URL_LINE}\n\n${text}`)).toEqual({ url: 'https://example.com/a', title: 'A', text })
  })

  it('is undefined when Exa has no content', () => {
    expect(parseExaMcpPage('No content found for the provided URL(s).')).toBeUndefined()
  })

  it.each([['nothing', ''], ['prose', 'Here is the page'], ['a page with no URL', '# A\n\nBody']])('throws on %s', (_name, text) => {
    expect(() => parseExaMcpPage(text)).toThrow()
  })
})

it('finds the reason a page could not be read, and only in that kind of error', () => {
  expect(exaMcpPageError('Error fetching URL(s): https://example.com/a: CRAWL_NOT_FOUND')).toBe('CRAWL_NOT_FOUND')
  expect(exaMcpPageError('web_fetch_exa error: web_fetch_exa timed out after 60s')).toBeUndefined()
})
