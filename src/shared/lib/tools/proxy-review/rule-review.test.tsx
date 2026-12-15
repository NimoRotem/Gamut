// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@renderer/lib/api', () => ({ apiFetch: vi.fn() }))

import { parseRuleProposal, type RuleProposalReview } from '@shared/lib/proxy/rules/proposal-schema'
import { RuleOutcomesList, RuleProposalRequestItem } from './rule-review'

const proposal: RuleProposalReview = {
  ruleKind: 'api', targetId: 'a1', targetName: 'me@acme.com', appliesTo: 'agent', effect: 'require',
  description: 'No financials', name: 'Review emails with financials', restatement: 'Drafts are not held.',
  patterns: ['POST /send'], coverage: [], warnings: [], tests: [{ name: 'figure', expect: false, passed: true, result: 'false' }],
}

function renderCard(overrides: Partial<RuleProposalReview>) {
  // As the renderer gets it: parsed from the request's payload.
  const parsed = parseRuleProposal(JSON.parse(JSON.stringify({ ...proposal, ...overrides })))
  render(<RuleProposalRequestItem reviewId="r1" agentSlug="a" proposal={parsed!} onComplete={() => {}} />)
}

describe('RuleProposalRequestItem', () => {
  it('shows a prompt as written, what it misses and who reads the requests, and no code', () => {
    renderCard({ prompt: 'Emails with financial figures.\nTalking about money is fine.', judgedBy: 'Gamut decision model' })
    expect(screen.getByTestId('rule-proposal-prompt').textContent).toBe('Emails with financial figures.\nTalking about money is fine.')
    expect(screen.getByText('Asks you about')).toBeTruthy()
    expect(screen.getByTestId('rule-proposal-restatement').textContent).toBe('Drafts are not held.')
    expect(screen.getByTestId('rule-proposal-judge').textContent).toBe('Matching requests are sent to your Gamut decision model, which can make mistakes.')
    expect(screen.queryByText('Show code')).toBeNull()
    expect(screen.queryByText(/the code returns true/)).toBeNull()
  })

  it('shows the prompt and the code of a rule with both, and that the code picks what the model reads', () => {
    renderCard({
      code: '(req) => req.body.external',
      prompt: 'Emails with `financial figures`',
      restatement: 'Only requests with `external` set are checked by the model.',
      judgedBy: 'Gamut decision model',
    })
    expect(screen.getByTestId('rule-proposal-prompt').textContent).toBe('Emails with `financial figures`')
    expect(screen.getByTestId('rule-proposal-restatement').querySelector('code')?.textContent).toBe('external')
    expect(screen.getByText('Show code')).toBeTruthy()
    expect(screen.getByText(/when the code returns true, unless a model finds that this doesn't cover them/)).toBeTruthy()
    expect(screen.getByTestId('rule-proposal-judge').textContent)
      .toBe('Requests the code returns true for are sent to your Gamut decision model, which can make mistakes.')
  })

  it('asks the person to read the code when a rule with code has no description', () => {
    renderCard({ code: '(req) => req.body.external', prompt: 'Emails with financial figures', restatement: '' })
    expect(screen.getByTestId('rule-proposal-restatement').textContent).toMatch(/read the code below before approving/)
  })

  it('shows the code of a rule with code, and no prompt', () => {
    renderCard({ code: '() => true' })
    expect(screen.getByText('What the code does')).toBeTruthy()
    expect(screen.getByText('Show code')).toBeTruthy()
    expect(screen.queryByTestId('rule-proposal-prompt')).toBeNull()
    expect(screen.queryByTestId('rule-proposal-judge')).toBeNull()
  })
})

describe('RuleOutcomesList', () => {
  it('says when the model was not sure or did not answer', () => {
    const outcome = { version: 1, restatement: '', name: 'Financials' }
    render(<RuleOutcomesList outcomes={[
      { ...outcome, ruleId: '1', effect: 'require', result: 'unsure' },
      { ...outcome, ruleId: '2', effect: 'allow', result: 'no_answer' },
    ]} />)
    const [unsure, unanswered] = screen.getByTestId('proxy-review-rule-outcomes').children
    expect(unsure.textContent).toBe("Rule Financials holds it: the model wasn't sure it's fine.")
    expect(unanswered.textContent).toBe("Rule Financials didn't allow it: no model could judge it.")
  })
})
