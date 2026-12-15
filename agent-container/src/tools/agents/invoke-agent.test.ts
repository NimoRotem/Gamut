import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockCallHost = vi.fn()
vi.mock('./host-client', async () => {
  const actual = await vi.importActual<typeof import('./host-client')>('./host-client')
  return { ...actual, callHost: (...args: unknown[]) => mockCallHost(...args) }
})

describe('invoke_agent attachments', () => {
  beforeEach(() => mockCallHost.mockReset())

  it('limits attachment input to 10 paths', async () => {
    const { makeInvokeAgentTool } = await import('./invoke-agent')
    const agentTool = makeInvokeAgentTool(() => 'caller-session') as {
      inputSchema: { attachments: { parse: (value: unknown) => unknown } }
    }

    expect(() => agentTool.inputSchema.attachments.parse(Array.from({ length: 10 }, (_, i) => `file-${i}`)))
      .not.toThrow()
    expect(() => agentTool.inputSchema.attachments.parse(Array.from({ length: 11 }, (_, i) => `file-${i}`)))
      .toThrow()
  })

  it('forwards attachment paths and caller session attribution', async () => {
    mockCallHost.mockResolvedValue({ sessionId: 'target-session', status: 'running' })
    const { makeInvokeAgentTool } = await import('./invoke-agent')
    const agentTool = makeInvokeAgentTool(() => 'caller-session')

    await (agentTool as { handler: (args: unknown) => Promise<unknown> }).handler({
      slug: 'target',
      prompt: 'Review these',
      attachments: ['/workspace/a.bin', 'relative/b.txt'],
    })

    expect(mockCallHost).toHaveBeenCalledWith(
      'invoke',
      {
        slug: 'target',
        prompt: 'Review these',
        attachments: ['/workspace/a.bin', 'relative/b.txt'],
      },
      expect.anything(),
      { callerSessionId: 'caller-session' },
    )
  })

  it('has no sync option, and returns the two header lines and the note the host sends', async () => {
    const note = 'The target agent is working on this prompt. You will be notified in this session when it finishes, with its last message. Do not poll get_agent_session_transcript or sleep while you wait.'
    mockCallHost.mockResolvedValue({ sessionId: 'target-session', status: 'running', error: note })
    const { makeInvokeAgentTool } = await import('./invoke-agent')
    const agentTool = makeInvokeAgentTool(() => 'caller-session') as {
      inputSchema: Record<string, unknown>
      handler: (args: unknown) => Promise<{ content: Array<{ text: string }> }>
    }

    const result = await agentTool.handler({ slug: 'target', prompt: 'Review', sync: true })

    expect(agentTool.inputSchema).not.toHaveProperty('sync')
    expect(mockCallHost.mock.calls[0][1]).not.toHaveProperty('sync')
    expect(result.content[0].text).toBe(`session_id: target-session\nstatus: running\n\nnote: ${note}`)
  })

  it('forwards a model and effort pick', async () => {
    mockCallHost.mockResolvedValue({ sessionId: 'target-session', status: 'running' })
    const { makeInvokeAgentTool } = await import('./invoke-agent')
    const agentTool = makeInvokeAgentTool(() => 'caller-session')

    await (agentTool as { handler: (args: unknown) => Promise<unknown> }).handler({ slug: 'target', prompt: 'Review', model: 'sonnet', effort: 'high', speed: 'fast' })

    expect(mockCallHost).toHaveBeenCalledWith('invoke', { slug: 'target', prompt: 'Review', model: 'sonnet', effort: 'high', speed: 'fast' }, expect.anything(), expect.anything())
  })
})
