// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { askUserQuestionRenderer } from './renderer'

const ExpandedView = askUserQuestionRenderer.ExpandedView!

const input = {
  questions: [
    { question: 'Which color?', header: 'Color', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false },
  ],
}

describe('AskUserQuestion transcript view', () => {
  it('shows an answer as the answer, with its option ticked', () => {
    render(<ExpandedView input={input} result={'The user answered: "Which color?"="Blue".'} />)
    expect(screen.getByText('Blue', { selector: 'div' })).toBeInTheDocument()
    expect(screen.queryByTestId('ask-user-question-unanswered')).not.toBeInTheDocument()
    expect(screen.getByText('✓')).toBeInTheDocument()
  })

  it('shows a skipped question as skipped, with the reason from its note', () => {
    render(
      <ExpandedView
        input={input}
        result={'The user answered: "Which color?"=(no option selected) notes: Blue. The user skipped question 1; a skip is not a yes.'}
        unansweredQuestions={{ 'Which color?': 'skipped' }}
        unansweredNotes={{ 'Which color?': 'Blue' }}
      />,
    )
    expect(screen.getByTestId('ask-user-question-unanswered')).toHaveTextContent('Skipped · Blue')
    expect(screen.queryByText('✓')).not.toBeInTheDocument()
  })

  it('shows a question skipped without a reason as just skipped', () => {
    render(
      <ExpandedView
        input={input}
        result={'The user did not answer the questions.'}
        unansweredQuestions={{ 'Which color?': 'skipped' }}
      />,
    )
    expect(screen.getByTestId('ask-user-question-unanswered')).toHaveTextContent(/^Skipped$/)
  })

  it('shows a reason an older CLI recorded as the answer text', () => {
    render(
      <ExpandedView
        input={input}
        result={'The user answered: "Which color?"="Not now, thanks".'}
        unansweredQuestions={{ 'Which color?': 'skipped' }}
      />,
    )
    expect(screen.getByTestId('ask-user-question-unanswered')).toHaveTextContent('Skipped · Not now, thanks')
    expect(screen.queryByText('✓')).not.toBeInTheDocument()
  })
})
