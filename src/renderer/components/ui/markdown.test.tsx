// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { DialogContext } from '@renderer/context/dialog-context'
import { FilePreviewProvider, getPreviewTabKey, useFilePreview } from '@renderer/context/file-preview-context'
import { AgentMarkdown } from '@renderer/components/messages/agent-markdown'
import { Markdown } from './markdown'

vi.mock('@renderer/router/use-route-location', () => ({
  useRouteLocation: () => ({ selectedAgentSlug: 'sales-helper', view: { kind: 'session', id: 'session-1' } }),
}))

function OpenTabs() {
  return <output>{useFilePreview().openTabs.map(getPreviewTabKey).join(',')}</output>
}

describe('Markdown', () => {
  afterEach(cleanup)

  it('opens links in a new window with noopener by default', () => {
    render(<Markdown>[Docs](https://example.com/docs)</Markdown>)
    const link = screen.getByRole('link', { name: 'Docs' })
    expect(link).toHaveAttribute('href', 'https://example.com/docs')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('opens a settings tab link in the app', () => {
    const openSettings = vi.fn()
    render(
      <DialogContext.Provider value={{ openSettings, closeSettings: vi.fn(), openWizard: vi.fn() }}>
        <Markdown>{'Browser use is off. [Open Browser settings](/settings/browser)'}</Markdown>
      </DialogContext.Provider>,
    )
    const link = screen.getByRole('link', { name: 'Open Browser settings' })
    expect(link).not.toHaveAttribute('target')
    fireEvent.click(link)
    expect(openSettings).toHaveBeenCalledWith('browser')
  })

  it('renders an unknown settings tab as plain text', () => {
    const openSettings = vi.fn()
    render(
      <DialogContext.Provider value={{ openSettings, closeSettings: vi.fn(), openWizard: vi.fn() }}>
        <Markdown>{'[Open](/settings/not-a-tab)'}</Markdown>
      </DialogContext.Provider>,
    )
    expect(screen.getByText('Open')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders a relative link in non-agent text as plain text', () => {
    render(<Markdown>{'[Docs](docs/setup.md)'}</Markdown>)
    expect(screen.getByText('Docs')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('navigates an agent page link in the app', async () => {
    const rootRoute = createRootRoute({
      component: () => (
        <>
          <Markdown>{'Add the key on the [Secrets page](/agents/sales-helper/secrets).'}</Markdown>
          <Outlet />
        </>
      ),
    })
    const secretsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: 'agents/$slug/secrets',
      component: () => <p>Secrets for sales-helper</p>,
    })
    const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: '/' })
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, secretsRoute]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    })
    render(<RouterProvider router={router} />)

    const link = await screen.findByRole('link', { name: 'Secrets page' })
    expect(link).not.toHaveAttribute('target')
    fireEvent.click(link)
    expect(await screen.findByText('Secrets for sales-helper')).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/agents/sales-helper/secrets')
  })

  it.each([
    ['an unknown agent page', '[Open](/agents/sales-helper/not-a-page)'],
    ['a placeholder slug', '[Open](/agents/<slug>/secrets)'],
  ])('renders %s as plain text', (_, markdown) => {
    render(<Markdown>{markdown}</Markdown>)
    expect(screen.getByText('Open')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('keeps a workspace file link as a link to the file where no side panel is open', () => {
    render(<Markdown agentSlug="sales-helper">{'[Open](/workspace/output/report.md)'}</Markdown>)
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/api/agents/sales-helper/files/output/report.md')
  })

  it.each([
    ['an encoded name', '/workspace/output/Q3%20report.md', '/workspace/output/Q3 report.md'],
    ['a heading anchor', '/workspace/output/report.md#results', '/workspace/output/report.md'],
    ['a malformed escape', '/workspace/output/%FF.md', '/workspace/output/%FF.md'],
    ['its file: form', 'file:///workspace/output/report.md', '/workspace/output/report.md'],
    ['a path relative to the open file', 'notes.md', '/workspace/blog/notes.md', '/workspace/blog'],
    ['a drive path', '/mounts/Drive/report.md', '/mounts/Drive/report.md'],
  ])('opens a workspace file link with %s in the side panel', (_, href, filePath, folder?: string) => {
    render(
      <FilePreviewProvider>
        <Markdown agentSlug="sales-helper" folder={folder}>{`[Open](${href})`}</Markdown>
        <OpenTabs />
      </FilePreviewProvider>,
    )
    const link = screen.getByRole('link', { name: 'Open' })
    // A real file URL, so a middle-click or a copied link still reaches the file.
    expect(link.getAttribute('href')).toMatch(/^\/api\/agents\/sales-helper\/(mount-)?files\//)
    fireEvent.click(link)
    expect(screen.getByRole('status').textContent).toBe(`file:sales-helper:${filePath}`)
  })

  it('frames a reply picture at full width, and opens its file in the side panel', () => {
    render(
      <FilePreviewProvider>
        <Markdown agentSlug="sales-helper" imageFrame>{'![Tram 28](/workspace/images/tram.jpg)'}</Markdown>
        <OpenTabs />
      </FilePreviewProvider>,
    )
    const picture = screen.getByRole('img', { name: 'Tram 28' })
    const frame = screen.getByRole('button', { name: 'Tram 28' })
    expect(picture).toHaveClass('opacity-0')
    fireEvent.load(picture)
    expect(picture).not.toHaveClass('opacity-0')
    expect(picture).toHaveClass('h-auto', 'max-w-full')
    fireEvent.click(frame)
    expect(screen.getByRole('status').textContent).toBe('file:sales-helper:/workspace/images/tram.jpg')
  })

  it('lays pictures out from how the agent ordered them: back to back in a row, a list item\'s opening ones as its thumbnails', () => {
    const text = [
      '![Tram](/workspace/images/tram.jpg)\n*Source: Wikimedia*\n![Bridge](/workspace/images/bridge.jpg)\n*Source: Flickr*',
      'Prose.',
      '- ![Belem](/workspace/images/belem.jpg) **Belem Tower** - riverside fort\n- ![Gate](/workspace/images/gate.jpg) ![Tower](/workspace/images/tower.jpg) **Two views**',
      '- **Alfama** ![Alley](/workspace/images/alley.jpg)\n  - ![Nested](/workspace/images/nested.jpg) in a nested list, as chat apps send it',
      '![Sensor](/workspace/images/sensor.jpg)\nThe icon ![Warning](/workspace/images/warning.png) means it needs attention.',
    ].join('\n\n')
    const { container } = render(<Markdown agentSlug="sales-helper" imageFrame>{text}</Markdown>)
    expect([...container.querySelectorAll('p[data-picture]')].map((p) => [p.querySelector('img')?.alt, p.textContent?.trim()])).toEqual([['Tram', 'Source: Wikimedia'], ['Bridge', 'Source: Flickr'], ['Sensor', 'The icon  means it needs attention.']])
    expect(screen.getByRole('img', { name: 'Warning' }).closest('[data-picture-frame]')).toBeNull()
    for (const name of ['Belem', 'Gate', 'Tower']) expect(screen.getByRole('img', { name })).toHaveClass('size-full', 'object-cover')
    expect(screen.getByRole('img', { name: 'Alley' })).not.toHaveClass('object-cover')
    expect(screen.getByRole('img', { name: 'Nested' })).not.toHaveClass('object-cover')
    expect(container.querySelectorAll('li[class~="after:clear-both"]')).toHaveLength(2)
    expect(screen.getByText('Belem Tower').closest('li > .flow-root')).not.toBeNull()
    fireEvent.error(screen.getByRole('img', { name: 'Belem' }))
    expect(screen.getByRole('status')).toHaveClass('size-24')
  })

  it("frames pictures only in an agent's reply", () => {
    const { container } = render(<AgentMarkdown text={'![Tram 28](/workspace/images/tram.jpg)'} mode="settled" agentSlug="sales-helper" />)
    expect(screen.getByRole('img', { name: 'Tram 28' })).not.toHaveClass('opacity-0')
    expect(container.querySelector('[data-picture]')).toBeNull()
    cleanup()
    render(<AgentMarkdown text={'![Tram 28](/workspace/images/tram.jpg)'} mode="settled" agentSlug="sales-helper" imageFrame />)
    expect(screen.getByRole('img', { name: 'Tram 28' })).toHaveClass('opacity-0')
  })

  it('keeps a loaded picture, linked or not, when a new screenshot alias arrives', () => {
    const text = '[![Tram 28](/workspace/images/tram.jpg)](/workspace/output/report.md)'
    const { rerender } = render(<Markdown agentSlug="sales-helper" imageFrame imageAliases={new Map()}>{text}</Markdown>)
    fireEvent.load(screen.getByRole('img', { name: 'Tram 28' }))
    rerender(<Markdown agentSlug="sales-helper" imageFrame imageAliases={new Map([['/tmp/shot.png', 'data:image/png;base64,AA==']])}>{text}</Markdown>)
    expect(screen.getByRole('img', { name: 'Tram 28' })).not.toHaveClass('opacity-0')
  })

  it('loads a replaced screenshot afresh after the old one failed', () => {
    const text = '![Shot](/tmp/shot.png)'
    const { rerender } = render(<Markdown agentSlug="sales-helper" imageFrame imageAliases={new Map([['/tmp/shot.png', 'data:image/png;base64,AA==']])}>{text}</Markdown>)
    fireEvent.error(screen.getByRole('img', { name: 'Shot' }))
    rerender(<Markdown agentSlug="sales-helper" imageFrame imageAliases={new Map([['/tmp/shot.png', 'data:image/png;base64,BB==']])}>{text}</Markdown>)
    expect(screen.queryByText("Couldn't load image")).toBeNull()
  })

  it('stops opening a file for a screenshot once its path holds a newer one', () => {
    const text = '![New](/workspace/shot.png)\n\n![Old](/tmp/shot.png)'
    const aliases = (workspace: string) => new Map([['/workspace/shot.png', workspace], ['/tmp/shot.png', 'data:image/png;base64,AA==']])
    const { rerender } = render(<FilePreviewProvider><Markdown agentSlug="sales-helper" imageFrame imageAliases={aliases('data:image/png;base64,AA==')}>{text}</Markdown></FilePreviewProvider>)
    expect(screen.getByRole('button', { name: 'Old' })).toBeInTheDocument()
    rerender(<FilePreviewProvider><Markdown agentSlug="sales-helper" imageFrame imageAliases={aliases('data:image/png;base64,BB==')}>{text}</Markdown></FilePreviewProvider>)
    expect(screen.queryByRole('button', { name: 'Old' })).toBeNull()
  })

  it('opens a linked picture as its own file, named by the file when it has no alt', () => {
    render(
      <FilePreviewProvider>
        <Markdown agentSlug="sales-helper" imageFrame>{'[![](/workspace/images/tram.jpg)](/workspace/output/report.md)'}</Markdown>
        <OpenTabs />
      </FilePreviewProvider>,
    )
    fireEvent.error(screen.getByRole('img', { name: 'tram.jpg' }))
    expect(screen.getByText("Couldn't load image")).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(screen.getByRole('status').textContent).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'tram.jpg' }))
    expect(screen.getByRole('status').textContent).toBe('file:sales-helper:/workspace/images/tram.jpg')
  })

  it('leaves a modifier-click on a file link to the browser', () => {
    render(
      <FilePreviewProvider>
        <Markdown agentSlug="sales-helper">{'[Open](/workspace/output/report.md)'}</Markdown>
        <OpenTabs />
      </FilePreviewProvider>,
    )
    fireEvent.click(screen.getByRole('link', { name: 'Open' }), { metaKey: true })
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it.each([
    ['a workspace folder', '/workspace/output/', '/workspace/output'],
    ['the workspace root', '/workspace/', '/workspace'],
    ['a drive root', '/mounts/Drive/', '/mounts/Drive'],
  ])('opens a folder link to %s in the folder browser', (_, href, rootPath) => {
    render(
      <FilePreviewProvider>
        <Markdown agentSlug="sales-helper">{`[Outputs](${href})`}</Markdown>
        <OpenTabs />
      </FilePreviewProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Outputs' }))
    expect(screen.getByRole('status').textContent).toBe(`folder:sales-helper:${rootPath}`)
  })

  it.each(['Enter', ' '])('opens a folder link from the keyboard with %j', (key) => {
    render(
      <FilePreviewProvider>
        <Markdown agentSlug="sales-helper">{'[Outputs](/workspace/output/)'}</Markdown>
        <OpenTabs />
      </FilePreviewProvider>,
    )
    fireEvent.keyDown(screen.getByRole('button', { name: 'Outputs' }), { key })
    expect(screen.getByRole('status').textContent).toBe('folder:sales-helper:/workspace/output')
  })

  it.each([
    ['an encoded traversal', '/workspace/output/..%2F..%2Fetc/passwd'],
    ['a heading only', '#results'],
    ['a path outside the agent files', '/etc/passwd'],
    ['a file: path outside the agent files', 'file:///etc/passwd'],
    ['a relative path, with no file to resolve it from', 'output/report.md'],
    ['a web address with no scheme', 'github.com/acme/repo'],
    ['a source file and line', 'src/a.ts:42'],
  ])('renders a workspace link with %s as plain text', (_, href) => {
    render(
      <FilePreviewProvider>
        <Markdown agentSlug="sales-helper">{`[Open](${href})`}</Markdown>
      </FilePreviewProvider>,
    )
    expect(screen.getByText('Open')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it.each([
    ['with no link handler of its own', undefined],
    ['whose own link handler passes on it', () => null],
  ])('opens an agent file link from agent text %s', (_, link) => {
    render(
      <FilePreviewProvider>
        <AgentMarkdown text="[Open](/workspace/output/report.md)" mode="settled" agentSlug="sales-helper" link={link} />
        <OpenTabs />
      </FilePreviewProvider>,
    )
    fireEvent.click(screen.getByRole('link', { name: 'Open' }))
    expect(screen.getByRole('status').textContent).toBe('file:sales-helper:/workspace/output/report.md')
  })

  it('never hands a file link to a caller\'s link handler', () => {
    const link = vi.fn((_href: string | undefined) => null)
    render(<AgentMarkdown text="[Open](/workspace/output/report.md) [Docs](notes.md)" mode="settled" agentSlug="sales-helper" link={link} />)
    expect(link.mock.calls.map(([href]) => href)).toEqual(['notes.md'])
  })

  it('keeps a protocol-relative web link as a link', () => {
    render(<Markdown agentSlug="sales-helper">{'[Site](//example.com/a)'}</Markdown>)
    expect(screen.getByRole('link', { name: 'Site' })).toHaveAttribute('target', '_blank')
  })

  it('applies the shared plugins: GFM autolinks with fullwidth trail handling', () => {
    const { container } = render(<Markdown>Pushed to **https://github.com/acme/widget-kit**（public）。</Markdown>)
    expect(container.querySelector('strong a')).toHaveAttribute('href', 'https://github.com/acme/widget-kit')
  })

  it('merges caller components over the defaults', () => {
    const components = { a: ({ children }: { children?: React.ReactNode }) => <button type="button">{children}</button> }
    render(<Markdown components={components}>[Go](https://example.com) **b**</Markdown>)
    expect(screen.getByRole('button', { name: 'Go' })).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })
})
