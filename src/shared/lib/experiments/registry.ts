/**
 * Every experiment the app offers, in the order Settings → Experiments lists
 * them. See `./index.ts` for how to add, gate and retire one.
 */
export interface ExperimentDefinition {
  /** Stable key in user settings. Never reuse an id for a different feature. */
  id: string
  /** Shown as the switch's label. */
  name: string
  /** One or two sentences: what turning it on adds, and where to find it. */
  description: string
}

export const EXPERIMENTS = [
  {
    id: 'todo-board',
    name: 'Todo board',
    description: 'Adds Todo to the sidebar: a board where you write down tasks, hand them to agents, and follow what is working, what needs your input, and what is done.',
  },
  {
    id: 'team-brain',
    name: 'Team Brain',
    description: 'Adds Team Brain to the sidebar: a shared wiki an agent builds from your Slack, Notion, Drive and more, mounted as a drive on the agents you choose. Set-up creates the Team Brain agent and its drive, then opens its first chat.',
  },
  {
    id: 'auto-model',
    name: 'Auto model',
    description: 'Adds Auto to the model picker: on an agent\'s home page and in quick dispatch, the model for a new chat is picked from what you type. Set the models it picks from in Settings → Model Providers. What you type is sent to your decision model before you send it.',
  },
  {
    id: 'dispatch-auto-agent',
    name: 'Auto agent in quick dispatch',
    description: 'In the desktop app\'s quick dispatch, the agent that fits what you type is selected for you. An agent you choose yourself stays. What you type is sent to your decision model before you send it.',
  },
] as const satisfies readonly ExperimentDefinition[]
