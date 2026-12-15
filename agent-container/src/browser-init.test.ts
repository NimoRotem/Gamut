import { readFileSync } from 'fs'
import path from 'path'
import vm from 'vm'
import { describe, expect, it } from 'vitest'

const SCRIPT = readFileSync(path.join(__dirname, '../browser-init/clipboard-capture.js'), 'utf8')

type CopyListener = (event: { clipboardData?: { getData: (type: string) => string } }) => void

function loadPage(selection = '') {
  const denied = () => Promise.reject(new Error('NotAllowedError: Read permission denied.'))
  const clipboard = {
    readText: denied,
    read: denied,
    writeText: () => Promise.reject(new Error('NotAllowedError: Write permission denied.')),
  }
  let onCopy: CopyListener | undefined
  vm.runInNewContext(SCRIPT, {
    navigator: { clipboard },
    addEventListener: (type: string, listener: CopyListener) => { if (type === 'copy') onCopy = listener },
    getSelection: () => selection,
    ClipboardItem: class { constructor(public items: Record<string, Blob>) {} },
    Blob,
  })
  return { clipboard, copy: (data?: string) => onCopy?.({ clipboardData: { getData: () => data ?? '' } }) }
}

describe('clipboard-capture init script', () => {
  it('leaves a read to the browser before the page copies anything', async () => {
    const { clipboard } = loadPage()
    await expect(clipboard.readText()).rejects.toThrow('Read permission denied')
  })

  it('returns what the page wrote with writeText, even when the browser refuses the write', async () => {
    const { clipboard } = loadPage()
    await expect(clipboard.writeText('https://share.example/abc')).resolves.toBeUndefined()
    await expect(clipboard.readText()).resolves.toBe('https://share.example/abc')
  })

  it('returns what a copy event carried, or the selection it copied', async () => {
    const page = loadPage('selected text')
    page.copy('https://share.example/set-data')
    await expect(page.clipboard.readText()).resolves.toBe('https://share.example/set-data')
    page.copy()
    await expect(page.clipboard.readText()).resolves.toBe('selected text')
  })

  it('returns the copied text from read() as a text/plain item', async () => {
    const { clipboard } = loadPage()
    await clipboard.writeText('copied')
    const [item] = await clipboard.read() as unknown as Array<{ items: Record<string, Blob> }>
    await expect(item.items['text/plain'].text()).resolves.toBe('copied')
  })
})
