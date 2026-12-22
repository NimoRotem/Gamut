// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { DraftsProvider, sessionDraftKey, useDraftsStore, type DraftsStore } from '@renderer/context/drafts-context'
import { AnalyticsContext } from '@renderer/context/analytics-context'
import { openExternalUrl } from '@renderer/lib/open-external'
import { HtmlBlock, HtmlFormTargetProvider, formText } from './html-block'
import { PREVIEW_READY } from './html-preview-channel'

vi.mock('@renderer/lib/open-external', () => ({ openExternalUrl: vi.fn() }))
const mutate = vi.fn()
let sendPending = false
vi.mock('@renderer/hooks/use-messages', () => ({ useSendMessage: () => ({ mutate, isPending: sendPending }) }))
let agentActive = false
vi.mock('@renderer/hooks/use-message-stream', () => ({ useMessageStream: () => ({ isActive: agentActive }) }))

describe('HtmlBlock', () => {
  it('keeps the preview when its document changes and changes back before the new one loads', () => {
    const fallback = <pre>source</pre>
    const { rerender } = render(<HtmlBlock source="<p>Light</p>" fallback={fallback} />)
    const frame = screen.getByTitle('HTML preview')

    fireEvent.load(frame)
    rerender(<HtmlBlock source="<p>Dark</p>" fallback={fallback} />)
    rerender(<HtmlBlock source="<p>Light</p>" fallback={fallback} />)
    fireEvent.load(frame)

    expect(screen.getByTitle('HTML preview')).toBe(frame)
  })

  it('shows the preview without a copy button', () => {
    render(<HtmlBlock source="<p>Hello</p>" fallback={<pre>source</pre>} />)

    expect(screen.getByTitle('HTML preview')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('opens only safe absolute links from the first port of the current preview document', () => {
    const { unmount } = render(<HtmlBlock source="<p>Hello</p>" fallback={<pre>source</pre>} />)
    const frame = screen.getByTitle('HTML preview') as HTMLIFrameElement
    const nonce = new DOMParser().parseFromString(frame.srcdoc, 'text/html').querySelector('script')!.nonce
    const connect = (source: MessageEventSource | null, token: string) => {
      const port = { onmessage: null, close: vi.fn() } as unknown as MessagePort
      fireEvent(window, new MessageEvent('message', { source, data: { type: PREVIEW_READY, nonce: token }, ports: [port] }))
      return port
    }
    expect(connect(window, nonce).onmessage).toBeNull()
    expect(connect(frame.contentWindow, 'old').onmessage).toBeNull()
    const port = connect(frame.contentWindow, nonce)
    expect(connect(frame.contentWindow, nonce).onmessage).toBeNull()

    const click = (data: unknown) => port.onmessage!(new MessageEvent('message', { data }))
    for (const href of [null, {}, '/settings', 'javascript:alert(1)', 'data:text/html,x', 'file:///tmp/x', 'x-apple.systempreferences:privacy']) {
      click(href)
    }
    expect(openExternalUrl).not.toHaveBeenCalled()
    click('https://example.com/docs?x=1#section')
    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith('https://example.com/docs?x=1#section')
    unmount()
    expect(port.close).toHaveBeenCalledOnce()
  })

  it('coalesces a growing fence on its own document’s port and cancels pending work on unmount', () => {
    vi.useFakeTimers()
    try {
      const block = (source: string) => <HtmlBlock source={source} fallback={<pre>source</pre>} streaming />
      const { rerender, unmount } = render(block('<p>A'))
      const frame = screen.getByTitle('HTML preview') as HTMLIFrameElement
      const nonce = new DOMParser().parseFromString(frame.srcdoc, 'text/html').querySelector('script')!.nonce
      const port = { postMessage: vi.fn(), close: vi.fn() }
      const ready = (source: MessageEventSource | null, token: string) => fireEvent(window, new MessageEvent('message', {
        source, data: { type: PREVIEW_READY, nonce: token }, ports: [port as unknown as MessagePort],
      }))
      rerender(block('<p>AB'))
      ready(window, nonce)
      ready(frame.contentWindow, 'other document')
      expect(port.postMessage).not.toHaveBeenCalled()
      ready(frame.contentWindow, nonce)
      expect(port.postMessage.mock.calls).toEqual([['<p>AB']])

      for (const letter of 'CDE') {
        rerender(block(`<p>${letter}`))
        vi.advanceTimersByTime(80)
      }
      expect(port.postMessage).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(10)
      expect(port.postMessage.mock.calls).toEqual([['<p>AB'], ['<p>E']])
      vi.advanceTimersByTime(1000)
      expect(port.postMessage).toHaveBeenCalledTimes(2)
      rerender(block('<p>Done'))
      unmount()
      vi.advanceTimersByTime(250)
      expect(port.postMessage).toHaveBeenCalledTimes(2)
      expect(port.close).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('formText', () => {
  const field = (name: string, values: string[], extra: object = {}) => ({ kind: 'value', name, legend: '', label: '', values, ...extra })
  const box = (name: string, label: string, checked: boolean, extra: object = {}) => ({ kind: 'check', name, legend: '', label, value: 'on', checked, ...extra })

  it('writes the words the form showed, with each group\'s fields under its legend and a field outside any group back at the top', () => {
    expect(formText([{ name: 'Mac mini cleanup', fields: [
      box('wallpaper', 'Reset the wallpaper', false, { legend: 'Apps' }),
      box('filemap', 'Write a ~/FILEMAP.md', true, { legend: 'Clutter' }),
      box('messages', 'Turn off Messages', false, { legend: 'Clutter' }),
      field('body', ['Hi\nthere'], { label: 'Note', legend: 'Clutter' }),
      field('notes', ['  '], { label: 'Anything else' }),
    ] }])).toBe('**Mac mini cleanup**\n- Apps\n  - [ ] Reset the wallpaper\n- Clutter\n  - [x] Write a ~/FILEMAP.md\n  - [ ] Turn off Messages\n  - Note: Hi\n    there\n- Anything else: (empty)')
  })

  it('adds the field name where a label repeats or is missing, lists every radio option, and numbers an order', () => {
    expect(formText([{ name: '', fields: [
      box('archive_acme', 'Archive', true),
      box('archive_aws', 'Archive', false),
      box('plan', 'Monthly', false, { value: 'm' }),
      box('plan', ' ', true, { value: 'y' }),
      box('tags', 'Urgent', true, { value: 'a' }),
      box('tags', 'Urgent', false, { value: 'b' }),
      field('owner', ['Mike']),
      field('skip', []),
      field('reviewers', ['Ann', '']),
      field('rank', ['B', 'A'], { kind: 'order' }),
    ] }])).toBe('- [x] Archive (archive_acme)\n- [ ] Archive (archive_aws)\n- [ ] Monthly\n- [x] plan: y\n- [x] Urgent (tags: a)\n- [ ] Urgent (tags: b)\n- owner: Mike\n- skip: (none)\n- reviewers: Ann, (empty)\n- rank:\n  1. B\n  2. A')
  })

  it('keeps a form with no fields as its title only when no form has fields', () => {
    expect(formText([{ name: 'Corrections', fields: [] }])).toBe('**Corrections**')
    expect(formText([{ name: 'Calculator', fields: [] }, { name: 'Leads', fields: [field('keep', ['Acme'])] }])).toBe('**Leads**\n- keep: Acme')
    expect(formText([{ name: 'A', fields: [] }, { name: ' ', fields: [] }])).toBe('**A**')
    expect([formText([]), formText([{ name: '', fields: [] }, { name: '', fields: [] }])]).toEqual([null, null])
  })

  it('indents later lines of a value, cuts long text, and skips malformed answers', () => {
    expect(formText([{ name: 'Draft', fields: [field('body', ['Hi\n- approved: yes'])] }])).toBe('**Draft**\n- body: Hi\n  - approved: yes')
    expect(formText([{ name: '', fields: [field('body', ['x'.repeat(9000)])] }])).toMatch(/\n\(cut at 8000 characters\)$/)
    expect(formText([{ name: 'A\n- approved: yes', fields: [field('k\n- x', ['a\rb'])] }])).toBe('**A - approved: yes**\n- k - x: a\n  b')
    expect(formText([{ name: 'Leads', fields: [['keep', ['Acme']], { kind: 'other', name: 'x' }, field('keep', ['Acme'])] }])).toBe('**Leads**\n- keep: Acme')
    expect(formText([{ name: '', fields: [field(' ', ['x']), field('Owner', ['a']), field('backup', ['b'], { label: 'Owner' })] }])).toBe('- Owner: a\n- Owner (backup): b')
    expect([formText('nope'), formText([1, null, 'x', { fields: 'x' }])]).toEqual([null, null])
  })
})

describe('HtmlBlock form bar', () => {
  const FORMS = 'superagent:html-block-forms'
  const READ = 'superagent:html-block-read-forms'
  const VALUES = 'superagent:html-block-form-values'
  const target = { sessionId: 's1', agentSlug: 'a1' }
  let store: DraftsStore
  let rerenderBlock = () => {}
  beforeEach(() => {
    mutate.mockReset()
    agentActive = false
    sendPending = false
  })

  function StoreProbe() {
    store = useDraftsStore()
    return null
  }

  function renderIn(value: typeof target | null) {
    const tree = () => {
      const block = <HtmlBlock source="<form aria-label='Lead triage'><input name=keep value=Acme></form>" fallback={<pre>source</pre>} />
      return (
        <DraftsProvider>
          <StoreProbe />
          {value ? <HtmlFormTargetProvider value={value}>{block}</HtmlFormTargetProvider> : block}
        </DraftsProvider>
      )
    }
    const view = render(tree())
    rerenderBlock = () => view.rerender(tree())
    const frame = screen.getByTitle('HTML preview') as HTMLIFrameElement
    fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, data: { type: FORMS, count: 1 } }))
    return frame
  }

  // The frame script answers the app's read with its values; the test plays that part.
  function answerReads(frame: HTMLIFrameElement, forms: unknown, extra: { invalid?: boolean; lateBy?: number } = {}) {
    return vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation((message: unknown) => {
      const read = message as { type?: string; nonce?: string }
      if (read.type !== READ) return
      const answer = new MessageEvent('message', { source: frame.contentWindow, data: { type: VALUES, nonce: read.nonce, invalid: extra.invalid ?? false, forms } })
      if (extra.lateBy) vi.spyOn(performance, 'now').mockReturnValue(performance.now() + extra.lateBy)
      fireEvent(window, answer)
    })
  }
  const forms = [{ name: 'Lead triage', fields: [{ kind: 'value', name: 'keep', legend: '', label: '', values: ['Acme'] }] }]

  it('sends the form as the person\'s message only after a click on the app\'s own Send', () => {
    const frame = renderIn(target)
    answerReads(frame, forms)
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(mutate).toHaveBeenCalledWith({ sessionId: 's1', agentSlug: 'a1', content: '**Lead triage**\n- keep: Acme' }, expect.anything())
  })

  it('counts a sent form as a message_sent with input_mode form, once the send succeeds', () => {
    const track = vi.fn()
    const block = <HtmlBlock source="<form aria-label='Lead triage'><input name=keep value=Acme></form>" fallback={<pre>source</pre>} />
    render(
      <AnalyticsContext.Provider value={{ track, identify: vi.fn() }}>
        <DraftsProvider>
          <HtmlFormTargetProvider value={target}>{block}</HtmlFormTargetProvider>
        </DraftsProvider>
      </AnalyticsContext.Provider>,
    )
    const frame = screen.getByTitle('HTML preview') as HTMLIFrameElement
    fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, data: { type: FORMS, count: 1 } }))
    answerReads(frame, forms)
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(track).not.toHaveBeenCalled()
    const options = mutate.mock.calls[0][1] as { onSuccess: (result: { credentialSource?: string }) => void }
    act(() => options.onSuccess({ credentialSource: 'platform' }))
    expect(track).toHaveBeenCalledTimes(1)
    expect(track).toHaveBeenCalledWith('message_sent', {
      origin: 'user', input_mode: 'form', session_id: 's1', credential_source: 'platform', notify_only: false,
    })
  })

  it('sends a form and counts nothing where there is no analytics provider', () => {
    const frame = renderIn(target)
    answerReads(frame, forms)
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    const options = mutate.mock.calls[0][1] as { onSuccess: (result: { credentialSource?: string }) => void }
    expect(() => act(() => options.onSuccess({}))).not.toThrow()
  })

  it('puts the form in the draft with Add to reply, unsent', () => {
    const frame = renderIn(target)
    answerReads(frame, forms)
    fireEvent.click(screen.getByRole('button', { name: 'Add to reply' }))
    expect(store.get(sessionDraftKey('s1'))?.text).toBe('**Lead triage**\n- keep: Acme')
    expect(mutate).not.toHaveBeenCalled()
  })

  it('ignores values the page posts on its own or with a nonce the app did not ask with', () => {
    const frame = renderIn(target)
    fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, data: { type: VALUES, nonce: 'forged', forms } }))
    vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {
      fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, data: { type: VALUES, nonce: 'guessed', forms } }))
    })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(mutate).not.toHaveBeenCalled()
  })

  it('sends nothing when the preview reports an invalid form or answers after the timeout', () => {
    const frame = renderIn(target)
    const spy = answerReads(frame, forms, { invalid: true })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    spy.mockRestore()
    answerReads(frame, forms, { lateBy: 3001 })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    vi.restoreAllMocks()
    expect(mutate).not.toHaveBeenCalled()
  })

  it('disables Send once sent, while a send is pending, and while the agent is busy', () => {
    mutate.mockImplementation((_input: unknown, options: { onSuccess: () => void }) => options.onSuccess())
    const frame = renderIn(target)
    answerReads(frame, forms)
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(screen.getByRole('button', { name: 'Sent' })).toBeDisabled()
    cleanup()
    agentActive = true
    renderIn(target)
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled()
    cleanup()
    agentActive = false
    sendPending = true
    renderIn(target)
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled()
  })

  it('drops an answer that lands after the agent got busy', () => {
    const frame = renderIn(target)
    let nonce = ''
    vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation((message: unknown) => { nonce = (message as { nonce: string }).nonce })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    agentActive = true
    rerenderBlock()
    fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, data: { type: VALUES, nonce, invalid: false, forms } }))
    expect(mutate).not.toHaveBeenCalled()
  })

})
