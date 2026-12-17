// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const toast = vi.hoisted(() => ({ warning: vi.fn(), info: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { showExportReport } from './export-report-toast'

const report = (problems: number, renamed = 0) => ({
  status: 'complete' as const,
  problems: Array.from({ length: problems }, (_, i) => ({ path: `f${i}`, reason: 'unreadable' as const })),
  problemCount: problems,
  renamed: Array.from({ length: renamed }, (_, i) => ({ path: `r\\${i}`, archivedAs: `r_${i}` })),
  renamedCount: renamed,
})

beforeEach(() => { vi.clearAllMocks() })
afterEach(cleanup)

it('says nothing when everything was exported', () => {
  showExportReport(report(0))
  showExportReport(null)
  expect(toast.warning).not.toHaveBeenCalled()
  expect(toast.info).not.toHaveBeenCalled()
})

it('names what was left out and why', () => {
  showExportReport(report(1))
  const [title, options] = toast.warning.mock.calls[0] as [string, { description: ReactNode; action?: unknown }]
  expect(title).toBe('Exported, but 1 item could not be fully included')
  render(<>{options.description}</>)
  expect(screen.getByTestId('export-report-items')).toHaveTextContent('f0: no permission to read it')
  expect(options.action).toBeUndefined()
})

it('shortens a long list and offers all of it to copy', () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  showExportReport({ ...report(6), problemCount: 250 })
  const [, options] = toast.warning.mock.calls[0] as [string, { description: ReactNode; action: { onClick: () => void } }]
  render(<>{options.description}</>)
  expect(screen.getByTestId('export-report-items')).toHaveTextContent('and 246 more')
  options.action.onClick()
  expect(writeText.mock.calls[0][0].split('\n')).toHaveLength(7)
  expect(writeText.mock.calls[0][0]).toContain('and 244 more')
  vi.unstubAllGlobals()
})

it('only informs when files were renamed', () => {
  showExportReport(report(0, 2))
  expect(toast.info).toHaveBeenCalledWith('Exported with 2 files renamed', expect.anything())
})
