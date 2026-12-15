import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { callHost, textResult, XAgentError } from './host-client'
import { invokeResultSchema } from './host-response-schemas'

const invocationMetadata = z.object({ _meta: z.object({ 'claudecode/toolUseId': z.string().min(1) }) })

export function makeInvokeAgentTool(getCallerSessionId: () => string) {
  return tool(
    'invoke_agent',
    `Send a message to an agent in this workspace, including your own. Omit slug to target your own agent, for example to start a worker session or continue one of your own sessions; that needs no approval.

If session_id is omitted, a new session is started on the target agent. If session_id is provided, the message is appended to that existing session. If that session is in the middle of a turn, the message joins the turn, the way a user's follow-up does.

The tool returns immediately with status 'running' and the session_id. You are notified in this session when the target finishes, with its last message. Do not poll get_agent_session_transcript or sleep while you wait, and do not re-invoke: that would start a duplicate run.

Use list_agents first to discover other agents' slugs. For your own sessions, read progress with /opt/gamut/bin/read-session.py <session_id> instead of get_agent_session_transcript, and rerun it to see new output.

Note: sessions started by invoke_agent cannot themselves invoke agents — invocation is one hop deep.`,
    {
      slug: z.string().optional().describe('Slug of the target agent (from list_agents). Omit to target your own agent.'),
      prompt: z.string().min(1).describe('Message to send to the target agent'),
      session_id: z.string().optional().describe('Optional existing session ID to continue. Omit to start a new session.'),
      attachments: z.array(z.string()).max(10).optional().describe('Up to 10 regular files under the caller\'s /workspace to send with the prompt. Paths may be absolute /workspace/... paths or workspace-relative paths.'),
      model: z.string().optional().describe('Optional model for a new session: a model id or a family name such as "sonnet", checked against the target agent\'s models. An unknown model is rejected with the list of valid ids. If not specified, uses the target agent\'s default. Leave out model, effort and speed unless the user asked for a specific one. Not allowed with session_id.'),
      effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional().describe('Optional effort level for a new session. If not specified, uses the target agent\'s default. Not allowed with session_id.'),
      speed: z.enum(['slow', 'normal', 'fast']).optional().describe('Optional processing-speed tier for a new session. If not specified, uses the target agent\'s default. Not allowed with session_id.'),
    },
    async (args, extra) => {
      try {
        const body: Record<string, unknown> = {
          slug: args.slug,
          prompt: args.prompt,
        }
        const metadata = invocationMetadata.safeParse(extra)
        if (metadata.success) body.callerToolUseId = metadata.data._meta['claudecode/toolUseId']
        if (args.session_id) body.sessionId = args.session_id
        if (args.attachments !== undefined) body.attachments = args.attachments
        if (args.model) body.model = args.model
        if (args.effort) body.effort = args.effort
        if (args.speed) body.speed = args.speed

        const data = await callHost('invoke', body, invokeResultSchema, { callerSessionId: getCallerSessionId() })
        const lines = [`session_id: ${data.sessionId}`, `status: ${data.status}`]
        if (data.error) {
          lines.push('', `note: ${data.error}`)
        }
        return textResult(lines.join('\n'))
      } catch (error) {
        const msg = error instanceof XAgentError ? error.message : String(error)
        return textResult(`Failed to invoke agent: ${msg}`, true)
      }
    },
  )
}
