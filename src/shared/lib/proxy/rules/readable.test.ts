import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { makeReadable } from './readable'

const wrap = (s: string, eol = '\r\n') => s.replace(/.{76}(?=.)/g, `$&${eol}`)
const base64 = (s: string | Buffer) => Buffer.from(s).toString('base64')

describe('makeReadable', () => {
  it('decodes base64 and base64url wherever they are', () => {
    const text = 'Our revenue last quarter was $4.2M. ¿Qué tal? 日本語 🙂 >>>???'
    expect(makeReadable({ a: [{ b: Buffer.from(text).toString('base64url') }], c: base64(text) }).value).toEqual({ a: [{ b: text }], c: text })
    expect(makeReadable(`data:text/plain;base64,${base64(text)}`).value).toBe(`data:text/plain;base64,${text}`)
  })

  it('shows an email with an encoded text part, a text attachment and a PDF', () => {
    const csv = 'name,salary\nDana,185000\nLee,172000\n'.repeat(20)
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(300_000)])
    const part = (type: string, content: string | Buffer) => `--b1\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(base64(content))}\r\n`
    const mime = `Subject: Report\r\nContent-Type: multipart/mixed; boundary="b1"\r\n\r\n${part('text/plain', 'Please see the attached pay list.')}${part('text/csv', csv)}${part('application/pdf; name="q3.pdf"', pdf)}--b1--\r\n`
    const { value, hiddenBytes } = makeReadable({ raw: Buffer.from(mime).toString('base64url') })
    const { raw } = value as { raw: string }
    expect(raw).toContain('\r\n\r\nPlease see the attached pay list.\r\n--b1\r\n')
    expect(raw).toContain(csv)
    expect(raw).toContain(`name="q3.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n[${pdf.length} bytes of binary content not shown]\r\n--b1--`)
    expect(hiddenBytes).toBe(pdf.length)
  })

  it.each([
    ['a last line that is full', 'x'.repeat(57 * 3)],
    ['a short last line', 'x'.repeat(57 * 3 + 10)],
  ])('reads wrapped base64 with %s, and leaves the text after it alone', (_name, text) => {
    for (const eol of ['\n', '\r\n']) {
      expect(makeReadable(`${wrap(base64(text), eol)}${eol}Thanks for reading`).value).toBe(`${text}${eol}Thanks for reading`)
      expect(makeReadable(`${wrap(base64(text), eol)}${eol}--boundary`).value).toBe(`${text}${eol}--boundary`)
    }
  })

  it('leaves ids, hashes, paths and prose as they are', () => {
    for (let i = 0; i < 5_000; i++) {
      for (const id of [randomUUID(), createHash('sha256').update(String(i)).digest('hex'), randomBytes(24).toString('base64url')]) {
        expect(makeReadable(id).value).toBe(id)
      }
    }
    const ordinary = {
      url: 'https://example.com/services/data/v61.0/sobjects/Contact/describe/layouts/standard',
      file: 'quarterly_planning_notes_final_version_two_reviewed.docx',
      word: 'Donaudampfschifffahrtsgesellschaftskapitaen',
      camel: 'getUserAccountBillingAddressPostalCodeValidatorFactory',
      n: 5, yes: true, none: null,
    }
    expect(makeReadable(ordinary)).toEqual({ value: ordinary, hiddenBytes: 0 })
  })

  // Every request body is written by an agent, and this runs on the host's own thread.
  it.each([
    ['one long line', 'A'.repeat(5_000_000)],
    ['wrapped lines that end in base64url', `${'A'.repeat(76)}\n`.repeat(65_000) + 'A-'],
    ['lines that grow', Array.from({ length: 3_000 }, (_, i) => 'A'.repeat(24 + i)).join('\n')],
    ['lines that shrink', Array.from({ length: 3_000 }, (_, i) => 'A'.repeat(3_024 - i)).join('\n')],
    ['short runs', 'abcdefghijklmnopqrstuvw '.repeat(200_000)],
    ['text in base64', base64('word '.repeat(750_000))],
  ])('takes time in proportion to the size: %s', (_name, body) => {
    const started = performance.now()
    makeReadable({ body })
    expect(performance.now() - started).toBeLessThan(1_500)
  })
})
