import { toast } from 'sonner'
import type { CompletedExportReport, ExportProblemReason } from '@shared/lib/services/export-report-schema'

const REASON_TEXT: Record<ExportProblemReason, string> = {
  missing: 'deleted during the export',
  unreadable: 'no permission to read it',
  unsupported: 'not a regular file',
  'read-error': 'could not be read',
  incomplete: 'only partly included',
}

/** Names shown in the toast; "Copy list" has the rest. */
const SHOWN = 4

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

function reportLines(report: CompletedExportReport): string[] {
  return [
    ...report.problems.map(({ path, reason }) => `${path}: ${REASON_TEXT[reason]}`),
    ...report.renamed.map(({ path, archivedAs }) => `${path}: renamed to ${archivedAs}`),
  ]
}

/** Say what an export left out or renamed. Stays until dismissed: a large export ends long after the click. */
export function showExportReport(report: CompletedExportReport | null): void {
  if (!report || report.problemCount + report.renamedCount === 0) return
  const lines = reportLines(report)
  const total = report.problemCount + report.renamedCount
  const title = report.problemCount > 0
    ? `Exported, but ${plural(report.problemCount, 'item')} could not be fully included`
    : `Exported with ${plural(report.renamedCount, 'file')} renamed`
  const options = {
    description: (
      <ul className="space-y-0.5" data-testid="export-report-items">
        {lines.slice(0, SHOWN).map((line) => <li key={line} className="break-all">{line}</li>)}
        {total > SHOWN && <li>and {total - SHOWN} more</li>}
      </ul>
    ),
    duration: Infinity,
    closeButton: true,
    ...(total > SHOWN && {
      action: {
        label: 'Copy list',
        onClick: () => {
          const unnamed = total - lines.length
          void navigator.clipboard.writeText([...lines, ...(unnamed > 0 ? [`and ${unnamed} more`] : [])].join('\n'))
        },
      },
    }),
  }
  if (report.problemCount > 0) toast.warning(title, options)
  else toast.info(title, options)
}
