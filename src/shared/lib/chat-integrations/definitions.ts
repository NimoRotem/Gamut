import type { AgentIntegrationDefinition } from '../agent-integrations/types'
import type { ChatProvider } from './config-schema'

const chat = { managementCapabilities: ['reset_conversation', 'session_timeout', 'tool_activity'] as const, family: 'chat', managementAccess: 'user' as const, settings: [{ key: 'showToolCalls', label: 'Show tool calls', type: 'boolean' as const }] }
export const CHAT_DIRECTORY_CAPABILITIES = ['list_users', 'list_channels', 'dm_by_user_id'] as const
export const SLACK_AGENT_INSTRUCTIONS = 'To mention a person in Slack, find their user_id with list_chat_users and write <@user_id> in the message. A plain @Name is not a mention.'

export const chatDefinitions: Record<ChatProvider, AgentIntegrationDefinition> = {
  teams: { ...chat, provider: 'teams', name: 'Microsoft Teams', capabilities: ['send_message', ...CHAT_DIRECTORY_CAPABILITIES], setup: { kind: 'teams-app', credentialFields: ['tenantId', 'appId', 'clientSecret'] },
    transports: ['direct', 'relay'] },
  telegram: { ...chat, provider: 'telegram', name: 'Telegram', capabilities: ['send_message'], setup: { kind: 'bot-token', credentialFields: ['botToken'] },
    // Long polling, or the bot's webhook when the host has a relay.
    transports: ['direct', 'relay'] },
  slack: { ...chat, provider: 'slack', name: 'Slack', capabilities: ['send_message', ...CHAT_DIRECTORY_CAPABILITIES, 'thread_broadcast'], agentInstructions: SLACK_AGENT_INSTRUCTIONS, setup: { kind: 'slack-app', credentialFields: ['botToken', 'appToken', 'signingSecret'] },
    // Socket Mode, or the app's request URLs once its webhooks are set up and verify.
    transports: ['direct', 'relay'] },
  imessage: { ...chat, provider: 'imessage', name: 'iMessage', capabilities: ['send_message'], agentInstructions: 'To contact the person who linked the integration, omit chat_id and user_id when there are no active chats. The verified iMessage setup conversation can be used before the person messages the agent. For other conversations or when several chats are active, supply the exact chat_id.', setup: { kind: 'imessage-gateway', credentialFields: ['gatewayUrl', 'token'] },
    // Live traffic stays on the socket; the relay carries what arrives while it's down.
    transports: ['direct', 'relay'] },
}
