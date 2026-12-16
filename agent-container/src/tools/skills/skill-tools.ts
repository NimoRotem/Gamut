// Keep the existing tool names for saved instructions and tool permissions.
import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { callHost, textResult, XAgentError } from '../agents/host-client'

const searchResponseSchema = z.object({
  skills: z.array(z.object({
    skillsetId: z.string(),
    skillsetName: z.string(),
    name: z.string(),
    description: z.string(),
    version: z.string(),
    path: z.string(),
  })),
  total: z.number(),
})

const installResponseSchema = z.object({ name: z.string(), directory: z.string() })

const errorText = (error: unknown) => (error instanceof XAgentError ? error.message : String(error))

export const searchTeamSkillsTool = tool(
  'search_team_skills',
  `Find uninstalled skills before building a new workflow. Search your team first (default). If no result fits, search again with source="community" for Gamut Community. Prefer a suitable team skill.`,
  {
    source: z.enum(['team', 'community']).optional().describe('Search one library. Defaults to team.'),
    query: z.string().optional().describe('Keywords to match against skill names and descriptions. Omit to list all.'),
  },
  async ({ query, source }) => {
    const community = source === 'community'
    const library = community ? 'Gamut Community' : 'team'
    const fallback = community ? '' : ' If no team skill fits, search again with source="community".'
    try {
      const data = await callHost('skills/search', { query, source }, searchResponseSchema)
      if (data.skills.length === 0) {
        const message = query
          ? `No ${library} skill matches "${query}". Retry with source="${source ?? 'team'}" and no query to list available skills.`
          : `No uninstalled ${library} skills are available.`
        return textResult(message + fallback)
      }
      const lines = data.skills.flatMap((skill) => [
        `- ${skill.name}${skill.version ? ` v${skill.version}` : ''} (skillset: ${skill.skillsetName}) - ${skill.description}`,
        `  skillset_id: ${skill.skillsetId}, skill_path: ${skill.path}`,
      ])
      const shown = data.total > data.skills.length
        ? `Showing ${data.skills.length} of ${data.total} skills. Add keywords to narrow the list.`
        : `Found ${data.total} skill(s).`
      return textResult(`${shown}\n\n${lines.join('\n')}\n\nInstall a suitable match with install_team_skill.${fallback}`)
    } catch (error) {
      return textResult(`Failed to search ${library} skills: ${errorText(error)}`, true)
    }
  },
)

export const installTeamSkillTool = tool(
  'install_team_skill',
  `Install a team or Gamut Community skill found by search_team_skills into this agent's /workspace/.claude/skills. Pass skillset_id and skill_path exactly as search_team_skills returned them. Follow workspace permissions and obtain any required approval first.`,
  {
    skillset_id: z.string().describe('The skillset_id of the search_team_skills result'),
    skill_path: z.string().describe('The skill_path of the search_team_skills result'),
  },
  async ({ skillset_id, skill_path }) => {
    try {
      const data = await callHost('skills/install', { skillsetId: skillset_id, skillPath: skill_path }, installResponseSchema)
      const skillFile = `/workspace/.claude/skills/${data.directory}/SKILL.md`
      return textResult(`Installed "${data.name}". Read ${skillFile} and follow it.`)
    } catch (error) {
      return textResult(`Failed to install skill: ${errorText(error)}`, true)
    }
  },
)
