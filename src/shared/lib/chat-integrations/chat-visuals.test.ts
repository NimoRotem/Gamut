import { describe, it, expect, vi } from 'vitest'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../agent-actor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent-actor')>()),
  agents: { require: () => ({ container: { status: async () => ({ status: 'running' }), fetch: fetchMock } }) },
}))

const { segments, segmentsSource, NoImageError } = await import('./chat-visuals')

const shape = (text: string, settledOnly: boolean) => {
  const split = segments(text, { settledOnly })
  return { segments: split.segments.map(({ kind, source }) => ({ kind, source })), tail: split.tail }
}

describe('segments', () => {
  it('splits a paragraph around a workspace image', () => {
    expect(shape('See ![chart](/workspace/a.png) here.\n\nNext', true)).toEqual({
      segments: [
        { kind: 'text', source: 'See ' },
        { kind: 'visual', source: '![chart](/workspace/a.png)' },
        { kind: 'text', source: ' here.\n\n' },
      ],
      tail: 'Next',
    })
  })

  it('keeps an image that ends the reply in the tail until everything is split', () => {
    const text = 'Intro\n\n![a](/workspace/a.png)'
    expect(shape(text, true)).toEqual({ segments: [{ kind: 'text', source: 'Intro\n\n' }], tail: '![a](/workspace/a.png)' })
    expect(shape(text, false).segments.at(-1)).toEqual({ kind: 'visual', source: '![a](/workspace/a.png)' })
  })

  it('names an image by each segment decoded once', () => {
    // An escaped slash names no file, and a stray % keeps its raw name.
    expect(shape('![a](/workspace/a%2Fb.png)', false).segments).toEqual([{ kind: 'text', source: '![a](/workspace/a%2Fb.png)' }])
    expect(shape('![a](/workspace/90%done/a.png)', false).segments).toEqual([{ kind: 'visual', source: '![a](/workspace/90%done/a.png)' }])
  })

  it('has no segments for an empty reply', () => {
    expect(shape('', false)).toEqual({ segments: [], tail: '' })
  })

  it('leaves relative paths, web images, images in code and images in tables as text', () => {
    for (const text of ['a ![x](img/a.png) and ![y](https://example.com/a.png)', '```\n![a](/workspace/a.png)\n```', 'a `![a](/workspace/a.png)`', '| a |\n| - |\n| ![a](/workspace/a.png) |']) {
      expect(shape(text, false)).toEqual({ segments: [{ kind: 'text', source: text }], tail: '' })
    }
  })

  it('finds the image itself, not the same text in inline code before it', () => {
    expect(shape('Write `![a](/workspace/a.png)` to get ![a](/workspace/a.png)', false).segments).toEqual([
      { kind: 'text', source: 'Write `![a](/workspace/a.png)` to get ' },
      { kind: 'visual', source: '![a](/workspace/a.png)' },
    ])
  })

  it('takes a link whose only content is an image as the visual', () => {
    expect(shape('See [![a](/workspace/a.png)](https://example.com) here', false).segments).toEqual([
      { kind: 'text', source: 'See ' },
      { kind: 'visual', source: '[![a](/workspace/a.png)](https://example.com)' },
      { kind: 'text', source: ' here' },
    ])
  })

  it('leaves an image as text where a cut would break the markup around it', () => {
    for (const text of [
      '**See ![a](/workspace/a.png) here**',
      '[See ![a](/workspace/a.png)](https://example.com)',
      '- one ![a](/workspace/a.png)\n- three',
      '- one\n- ![a](/workspace/a.png)\n- three',
      '- one\n  - ![a](/workspace/a.png)',
      '> ![a](/workspace/a.png)',
      '# Title ![a](/workspace/a.png)',
      '[![a](/workspace/a.png)][docs]',
      '<span>![a](/workspace/a.png)</span>',
    ]) {
      expect(shape(text, false)).toEqual({ segments: [{ kind: 'text', source: text }], tail: '' })
    }
  })

  it('takes an image whose alt text holds another image as one visual', () => {
    const text = '![![inner](/workspace/in.png)](/workspace/out.png)'
    expect(shape(text, false).segments).toEqual([{ kind: 'visual', source: text }])
  })

  it('takes a mermaid, math or html fence in any case as a visual, not another language or a 4-space-indented fence', () => {
    const kinds = (text: string) => shape(text, false).segments.map((segment) => segment.kind)
    for (const language of ['mermaid', 'math', 'html', 'htm', 'MERMAID']) {
      expect(kinds(`Intro\n\n\`\`\`${language}\nx\n\`\`\`\n\nAfter`)).toEqual(['text', 'visual', 'text'])
    }
    expect(kinds('```ts\nx\n```')).toEqual(['text'])
    expect(kinds('    ```mermaid\n    x\n    ```')).toEqual(['text'])
  })

  it('leaves a fence in a list or a quote as text, where cutting it out would break them', () => {
    for (const text of ['- step\n  ```mermaid\n  A --> B\n  ```', '- ```mermaid\nA --> B\n```', '> ```mermaid\nA --> B\n```', '> ```mermaid\n> A --> B\n> ```']) {
      expect(shape(text, false)).toEqual({ segments: [{ kind: 'text', source: text }], tail: '' })
    }
  })

  it('gives up on a render when the send it is part of runs out of time', async () => {
    // A render that answers only when its request is aborted.
    fetchMock.mockImplementation((_path: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    }))
    const [visual] = segments('```mermaid\nA --> B\n```', { settledOnly: false }).segments
    if (visual.kind !== 'visual') throw new Error('expected a visual')

    await expect(visual.draw('agent', Date.now() + 50)).rejects.toBeInstanceOf(NoImageError)
    fetchMock.mockClear()
    await expect(visual.draw('agent', Date.now() - 1)).rejects.toBeInstanceOf(NoImageError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('splits a fence that follows a prose line with no blank line between', () => {
    expect(shape('Here:\n```mermaid\nA --> B\n```', false).segments).toEqual([
      { kind: 'text', source: 'Here:\n' },
      { kind: 'visual', source: '```mermaid\nA --> B\n```' },
    ])
  })

  it("sends a list item's thumbnail after its list, which stays one message, and rejoins it as a picture for a retry", () => {
    const text = '- ![a](/workspace/a.png) **A** - one\n- **B** - two\n\nNext'
    expect(shape(text, false).segments).toEqual([
      { kind: 'text', source: '- **A** - one\n- **B** - two' },
      { kind: 'visual', source: '![a](/workspace/a.png) ' },
      { kind: 'text', source: '\n\nNext' },
    ])
    expect(segmentsSource(segments(text, { settledOnly: false }).segments)).toBe('- **A** - one\n- **B** - two\n\n![a](/workspace/a.png) \n\nNext')
    expect(shape('- ![a](/workspace/a.png) ![b](/workspace/b.png) **A**', false).segments.map(({ kind }) => kind)).toEqual(['text', 'visual', 'visual'])
  })

  it("keeps a list whole around its thumbnails: an item's sub-items stay nested, and a loose list stays one message", () => {
    expect(shape('- ![a](/workspace/a.png) **A**\n  - fits a shelf\n- **B**', false).segments[0]).toEqual({ kind: 'text', source: '- **A**\n  - fits a shelf\n- **B**' })
    const loose = '1. ![a](/workspace/a.png) **A**\n\n1. ![b](/workspace/b.png) **B**\n\nNext'
    expect(shape(loose, false).segments.map(({ kind, source }) => [kind, source])).toEqual([
      ['text', '1. **A**\n\n1. **B**'],
      ['visual', '![a](/workspace/a.png) '],
      ['visual', '![b](/workspace/b.png) '],
      ['text', '\n\nNext'],
    ])
    // A block the list does not take in ends it: an under-indented picture, or another kind of list.
    expect(shape('- ![a](/workspace/a.png) A\n\n ![b](/workspace/b.png)\n\nDone', false).segments.map(({ source }) => source)).toEqual(['- A', '![a](/workspace/a.png) ', '\n\n ', '![b](/workspace/b.png)', '\n\nDone'])
    expect(shape('- ![a](/workspace/a.png) A\n\n1. B', false).segments.map(({ source }) => source)).toEqual(['- A', '![a](/workspace/a.png) ', '\n\n1. B'])
    // An item's indented picture stays in its item, and the item's thumbnail still follows the whole list.
    expect(shape('1. ![a](/workspace/a.png) **A**\n\n   ![b](/workspace/b.png)\n\n2. **B**', false).segments.map(({ source }) => source)).toEqual(['1. **A**\n\n   ![b](/workspace/b.png)\n\n2. **B**', '![a](/workspace/a.png) '])
    // An item's indented paragraph is part of the list.
    expect(shape('- ![a](/workspace/a.png) A\n\n  more\n\n- B\n\nDone', false).segments.map(({ source }) => source)).toEqual(['- A\n\n  more\n\n- B', '![a](/workspace/a.png) ', '\n\nDone'])
    // Streaming, the list waits until a block that does not continue it settles.
    expect(shape('1. ![a](/workspace/a.png) **A**\n\n1. **B', true)).toEqual({ segments: [], tail: '1. ![a](/workspace/a.png) **A**\n\n1. **B' })
    expect(shape('1. ![a](/workspace/a.png) **A**\n\nDone\n\nMore', true).segments.map(({ source }) => source)).toEqual(['1. **A**', '![a](/workspace/a.png) ', '\n\nDone\n\n'])
  })

  it('splits two images in a row', () => {
    expect(shape('![a](/workspace/a.png)\n![b](file:///workspace/b.jpg)', false).segments).toEqual([
      { kind: 'visual', source: '![a](/workspace/a.png)' },
      { kind: 'text', source: '\n' },
      { kind: 'visual', source: '![b](file:///workspace/b.jpg)' },
    ])
  })
})
