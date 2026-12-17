import { z } from 'zod'

/** Why an export left a file out, or holds only part of it. */
export const exportProblemReasonSchema = z.enum([
  /** Gone by the time the export reached it. */
  'missing',
  /** The app may not read it. */
  'unreadable',
  /** Not an ordinary file any more (replaced by a folder, a link or a pipe). */
  'unsupported',
  /** Storage failed before a byte of it was read. */
  'read-error',
  /** Storage failed part-way: the archive holds the beginning of the file. */
  'incomplete',
])

export type ExportProblemReason = z.infer<typeof exportProblemReasonSchema>

/** How many files a report names. The totals count all of them. */
export const MAX_REPORTED_EXPORT_FILES = 100

export const exportProblemSchema = z.object({
  /** Workspace path; a folder ends with `/`. */
  path: z.string(),
  reason: exportProblemReasonSchema,
})

export type ExportProblem = z.infer<typeof exportProblemSchema>

export const exportRenameSchema = z.object({
  path: z.string(),
  archivedAs: z.string(),
})

/** How one export ended, for the client that downloaded it: the response is already on its way when a file fails. */
export const exportReportSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('complete'),
    problems: z.array(exportProblemSchema).max(MAX_REPORTED_EXPORT_FILES),
    problemCount: z.number().int().nonnegative(),
    renamed: z.array(exportRenameSchema).max(MAX_REPORTED_EXPORT_FILES),
    renamedCount: z.number().int().nonnegative(),
  }),
  z.object({
    status: z.literal('failed'),
    error: z.string(),
  }),
])

export type ExportReport = z.infer<typeof exportReportSchema>
export type CompletedExportReport = Extract<ExportReport, { status: 'complete' }>

/** Chosen by the client, so it can ask for the report without reading a response header. */
export const exportIdSchema = z.string().uuid()
