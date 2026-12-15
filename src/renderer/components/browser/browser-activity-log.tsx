import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ScrollArea } from '@renderer/components/ui/scroll-area'
import { useMessageStream, type SubagentInfo } from '@renderer/hooks/use-message-stream'
import { getToolRenderer } from '@shared/lib/tools/renderers'

const BROWSER_TOOL_PREFIX = 'mcp__browser__'
const MAX_ENTRIES = 80

/** One browser tool call seen in the session stream. */
interface BrowserCall {
  key: string
  name: string
  /** The call's input as streamed JSON text; empty when the stream names only the tool. */
  input: string
}

interface StreamedTool {
  id: string
  name: string
  partialInput: string
}

interface BrowserActivityLogProps {
  sessionId: string
  agentSlug: string
}

/**
 * The browser tool calls the session stream shows while this log is mounted.
 * It reads nothing back, so after a reload it starts empty.
 */
export function BrowserActivityLog({ sessionId, agentSlug }: BrowserActivityLogProps) {
  const [calls, setCalls] = useState<BrowserCall[]>([])
  const bottomSentinelRef = useRef<HTMLDivElement>(null)
  const addCalls = useCallback((seen: BrowserCall[]) => setCalls((current) => mergeCalls(current, seen)), [])

  const newestKey = calls[calls.length - 1]?.key
  useEffect(() => {
    bottomSentinelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [newestKey])

  return (
    <>
      <BrowserCallWatcher sessionId={sessionId} agentSlug={agentSlug} onCalls={addCalls} />
      {calls.length === 0 ? (
        <div className="flex-1 min-h-0 flex items-center justify-center px-4 py-4">
          <span className="text-xs text-muted-foreground">No browser activity yet</span>
        </div>
      ) : (
        <ScrollArea className="flex-1 min-h-0">
          <div className="px-4 py-2">
            <ol className="space-y-2.5">
              {calls.map((call) => (
                <BrowserCallRow key={call.key} name={call.name} input={call.input} />
              ))}
            </ol>
            <div ref={bottomSentinelRef} />
          </div>
        </ScrollArea>
      )}
    </>
  )
}

/** Adds the calls not in the log yet, updates the input of the others, and keeps the newest MAX_ENTRIES. */
function mergeCalls(current: BrowserCall[], seen: BrowserCall[]): BrowserCall[] {
  const next = [...current]
  for (const call of seen) {
    const index = next.findIndex((logged) => logged.key === call.key)
    if (index >= 0) next[index] = call
    else next.push(call)
  }
  return next.slice(-MAX_ENTRIES)
}

function browserCallsInStream(tools: readonly StreamedTool[], subagents: readonly SubagentInfo[]): BrowserCall[] {
  const calls: BrowserCall[] = []
  for (const tool of tools) {
    if (tool.name.startsWith(BROWSER_TOOL_PREFIX)) calls.push({ key: tool.id, name: tool.name, input: tool.partialInput })
  }
  // A subagent's calls reach the stream only as progress: the tool it last
  // called and how many calls it has made, without their input.
  for (const sub of subagents) {
    if (!sub.parentToolId || !sub.lastToolName?.startsWith(BROWSER_TOOL_PREFIX)) continue
    // By run, not agent: a run resumed by SendMessage keeps the agent id and can count from 1 again.
    calls.push({ key: `${sub.parentToolId}:${sub.usage?.tool_uses ?? 0}`, name: sub.lastToolName, input: '' })
  }
  return calls
}

const STREAM_FIELDS = ['streamingToolUses', 'activeSubagents'] as const

/**
 * Renders nothing. The stream changes on every token a subagent streams, so
 * this component subscribes to it in the log's place, and reports only the
 * browser calls that are new or whose input changed.
 */
function BrowserCallWatcher({ sessionId, agentSlug, onCalls }: BrowserActivityLogProps & {
  onCalls: (calls: BrowserCall[]) => void
}) {
  const { streamingToolUses, activeSubagents } = useMessageStream(sessionId, agentSlug, STREAM_FIELDS)
  // The browser calls in the stream at the last check: key to input.
  const lastSeen = useRef<ReadonlyMap<string, string>>(new Map())

  // Before paint, so the log never shows a frame without a call that has started.
  useLayoutEffect(() => {
    const calls = browserCallsInStream(streamingToolUses, activeSubagents ?? [])
    const changed = calls.filter((call) => lastSeen.current.get(call.key) !== call.input)
    lastSeen.current = new Map(calls.map((call) => [call.key, call.input]))
    if (changed.length > 0) onCalls(changed)
  }, [streamingToolUses, activeSubagents, onCalls])

  return null
}

const BrowserCallRow = memo(function BrowserCallRow({ name, input }: { name: string; input: string }) {
  const renderer = getToolRenderer(name)
  const Icon = renderer?.icon
  let summary: string | null = null
  if (renderer?.getSummary && input) {
    try {
      summary = renderer.getSummary(JSON.parse(input))
    } catch { /* partial JSON */ }
  }

  return (
    <li className="flex items-center gap-1 text-xs rounded-item border border-border/30 px-2 py-1">
      {Icon && <Icon className="h-2.5 w-2.5 shrink-0 text-muted-foreground/70" />}
      <span className="font-medium text-foreground/80 shrink-0">
        {renderer?.displayName ?? name.replace(BROWSER_TOOL_PREFIX, '')}
      </span>
      {summary && (
        <span className="text-foreground/70 truncate min-w-0">{summary}</span>
      )}
    </li>
  )
})
