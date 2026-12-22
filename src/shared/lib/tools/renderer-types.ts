import type { ToolDefinition, UnansweredReason } from './types'

/** Bind React views to shared metadata without duplicating names or summaries. */
export function defineToolRenderer(
  definition: ToolDefinition,
  views: Omit<ToolRenderer, 'displayName' | 'getSummary'>,
) {
  return {
    ...views,
    definition,
    displayName: definition.rendererDisplayName ?? definition.displayName,
    getSummary: definition.getSummary,
  }
}

/**
 * Props passed to custom expanded view components
 */
export interface ToolRendererProps {
  input: unknown
  result?: string | null
  isError?: boolean
  agentSlug?: string
  /** AskUserQuestion only: questions that ended without an answer, by question text. */
  unansweredQuestions?: Record<string, UnansweredReason>
  /** What the person wrote about not answering those questions, by question text. */
  unansweredNotes?: Record<string, string>
}

/**
 * Props passed to streaming view components
 */
export interface StreamingToolRendererProps {
  partialInput: string
}

/**
 * Props passed to custom collapsed content components
 */
export interface CollapsedContentProps {
  input: unknown
  result?: string | null
  isError?: boolean
  agentSlug?: string
}

/**
 * Configuration for a tool-specific renderer
 */
export interface ToolHeaderProps extends ToolRendererProps {
  toolUseId: string
  sessionId?: string
  isSessionActive?: boolean
  expanded: boolean
  toggleDetails: () => void
}

export interface ToolRenderer {
  /** Tools with a primary destination can keep their details on a separate disclosure. */
  Header?: React.ComponentType<ToolHeaderProps>

  /**
   * Human-friendly name to display instead of the raw tool name
   * e.g., "Request Secret" instead of "mcp__user-input__request_secret"
   */
  displayName?: string

  /**
   * Extract a short summary from the input to show in collapsed view
   * Return null to fall back to showing just the tool name
   */
  getSummary?: (input: unknown) => string | null

  /**
   * Custom icon for this tool (optional)
   */
  icon?: React.ComponentType<{ className?: string }>

  /**
   * Custom component for the expanded view
   * If not provided, falls back to generic JSON display
   */
  ExpandedView?: React.ComponentType<ToolRendererProps>

  /**
   * Custom component for streaming state
   * If not provided, falls back to generic streaming display
   */
  StreamingView?: React.ComponentType<StreamingToolRendererProps>

  /**
   * Custom component rendered in the collapsed header row
   * Rendered after the summary text, before the chevron
   */
  CollapsedContent?: React.ComponentType<CollapsedContentProps>

  /** A more specific renderer for this input, e.g. a Bash call to a known service. */
  resolve?: (input: unknown) => ToolRenderer | undefined
}
