/**
 * What an export could not include, and how it ended.
 *
 * An export streams: by the time a file fails, the response has been 200 for a
 * while and can only be cut off. So a file that cannot be read is left out and
 * recorded here, and the client asks for the record once its download ends.
 */
import path from 'path'
import { appState, defineNamespace } from '@shared/lib/app-state'
import { WorkspaceFileError } from '@shared/lib/agent-actor'
import { captureException, captureMessage } from '@shared/lib/error-reporting'
import {
  exportReportSchema,
  MAX_REPORTED_EXPORT_FILES,
  type CompletedExportReport,
  type ExportProblem,
  type ExportProblemReason,
  type ExportReport,
} from './export-report-schema'

const reports = defineNamespace({
  name: 'agent:export-report',
  consistency: 'strong',
  schema: exportReportSchema,
  // The client asks as soon as its download ends; the rest covers a slow one.
  expiry: { ttlMs: 60 * 60_000, onUpdate: 'reset' },
})

export async function storeExportReport(agentSlug: string, exportId: string, report: ExportReport): Promise<void> {
  await appState().set(reports.key(agentSlug, exportId), report)
}

export async function readExportReport(agentSlug: string, exportId: string): Promise<ExportReport | null> {
  return (await appState().get(reports.key(agentSlug, exportId)))?.value ?? null
}

/** A failure that ends the export, worded for the person who asked for it. */
export class ExportFailedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ExportFailedError'
  }
}

export function exportFailureMessage(error: unknown): string {
  if (error instanceof ExportFailedError) return error.message
  return `Unexpected error: ${error instanceof Error && error.message ? error.message : String(error)}`
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string') return code
  return error instanceof Error ? error.name : 'unknown'
}

function reasonFor(error: unknown): ExportProblemReason {
  if (!(error instanceof WorkspaceFileError)) return 'read-error'
  if (error.code === 'not-found') return 'missing'
  if (error.code === 'not-accessible') return 'unreadable'
  return 'unsupported'
}

const count = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1)

/** Collects what goes wrong in one export. Names are capped, so an export of any size reports in bounded memory. */
export class ExportProblems {
  private readonly problems: ExportProblem[] = []
  private problemCount = 0
  private readonly renamed: CompletedExportReport['renamed'] = []
  private renamedCount = 0
  private readonly reasons = new Map<string, number>()
  private readonly codes = new Map<string, number>()
  private readonly extensions = new Map<string, number>()

  constructor(
    private readonly agentSlug: string,
    private readonly type: 'full' | 'template',
  ) {}

  get any(): boolean {
    return this.problemCount > 0
  }

  /** A file or folder that is not in the archive. */
  leftOut(workspacePath: string, error: unknown): void {
    this.record(workspacePath, reasonFor(error), error)
  }

  /** A file whose beginning is already in the archive. */
  cutShort(workspacePath: string, error: unknown): void {
    this.record(workspacePath, 'incomplete', error)
  }

  archivedAs(workspacePath: string, entryName: string): void {
    this.renamedCount += 1
    if (this.renamed.length < MAX_REPORTED_EXPORT_FILES) this.renamed.push({ path: workspacePath, archivedAs: entryName })
  }

  private record(workspacePath: string, reason: ExportProblemReason, error: unknown): void {
    this.problemCount += 1
    count(this.reasons, reason)
    count(this.codes, errorCode(error))
    count(this.extensions, workspacePath.endsWith('/') ? '(folder)' : path.posix.extname(workspacePath) || '(none)')
    if (this.problems.length < MAX_REPORTED_EXPORT_FILES) {
      this.problems.push({ path: workspacePath, reason })
      console.warn(`[AgentExport] ${this.agentSlug}: ${workspacePath} ${reason}:`, error)
    }
  }

  completed(): CompletedExportReport {
    return {
      status: 'complete',
      problems: this.problems,
      problemCount: this.problemCount,
      renamed: this.renamed,
      renamedCount: this.renamedCount,
    }
  }

  /** Counts only: what a customer calls their files stays on their machine. */
  private summary(): Record<string, unknown> {
    return {
      agentSlug: this.agentSlug,
      problemCount: this.problemCount,
      reasons: Object.fromEntries(this.reasons),
      codes: Object.fromEntries(this.codes),
      extensions: Object.fromEntries([...this.extensions].sort((a, b) => b[1] - a[1]).slice(0, 10)),
      renamedCount: this.renamedCount,
    }
  }

  /** One event per export, however many files it left out. */
  captureLeftOut(): void {
    if (!this.any) return
    captureMessage('Agent export left files out', {
      level: 'warning',
      tags: { area: 'agent-export', type: this.type },
      extra: this.summary(),
      fingerprint: ['agent-export-left-files-out'],
    })
  }

  captureFailure(error: unknown): void {
    console.error(`[AgentExport] ${this.agentSlug}: ${this.type} export failed:`, error)
    captureException(error, { tags: { area: 'agent-export', type: this.type }, extra: this.summary() })
  }
}
