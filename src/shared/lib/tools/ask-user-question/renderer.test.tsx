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

  describe('inline Markdown', () => {
    const markdownInput = {
      questions: [{
        question: 'Run `dream` **every night**? See [the schedule docs](https://example.com/schedules) or https://example.com/help',
        header: 'Schedule',
        options: [
          { label: '**Nightly** at `03:00`', description: 'Runs as `0 3 * * *`, *after* backups' },
          { label: 'Cron 0 3 * * *', description: 'Cron 0 */6 * * *' },
        ],
        multiSelect: false,
      }],
    }

    it('draws inline code, bold, italic and links in the question, labels and descriptions', () => {
      const { container } = render(<ExpandedView input={markdownInput} />)

      expect(screen.getByText('dream').tagName).toBe('CODE')
      expect(screen.getByText('every night').tagName).toBe('STRONG')
      expect(screen.getByRole('link', { name: 'the schedule docs' })).toHaveAttribute('href', 'https://example.com/schedules')
      expect(screen.getByRole('link', { name: 'https://example.com/help' })).toHaveAttribute('href', 'https://example.com/help')
      expect(screen.getByText('Nightly').tagName).toBe('STRONG')
      expect(screen.getByText('03:00').tagName).toBe('CODE')
      expect(screen.getByText('0 3 * * *').tagName).toBe('CODE')
      expect(screen.getByText('after').tagName).toBe('EM')
      expect(container.textContent).toContain('Cron 0 3 * * *- Cron 0 */6 * * *')
      expect(container.querySelector('p, ul, ol, li, hr')).toBeNull()
    })

    it('ticks the answered option by its raw label, Markdown symbols included', () => {
      render(
        <ExpandedView
          input={markdownInput}
          result={`The user answered: "${markdownInput.questions[0].question}"="**Nightly** at \`03:00\`".`}
        />,
      )
      const ticked = screen.getByText('✓').parentElement!
      expect(ticked).toHaveTextContent('Nightly at 03:00')
      expect(ticked).toHaveClass('font-medium')
    })

    it('draws a chosen option in the answer line the way the option is drawn, and a typed answer as typed', () => {
      const question = markdownInput.questions[0].question
      const { container, rerender } = render(
        <ExpandedView input={markdownInput} result={`The user answered: "${question}"="**Nightly** at \`03:00\`".`} />,
      )
      const answerLine = () => container.querySelector('.text-green-800')!
      expect(answerLine()).toHaveTextContent('Nightly at 03:00')
      expect(answerLine().querySelector('strong')).toHaveTextContent('Nightly')

      rerender(<ExpandedView input={markdownInput} result={`The user answered: "${question}"="at *my* time".`} />)
      expect(answerLine()).toHaveTextContent('at *my* time')
      expect(answerLine().querySelector('em')).toBeNull()
    })

    it.each([
      'Cron 0 3 * * *',
      'Cron 0 */6 * * *',
      '* * *',
      '3. Third option',
      '- none',
      '#1 priority',
      '> 10 items',
      'snake_case_name',
    ])('shows %j exactly as written in the question, a label and a description', (text) => {
      const { container } = render(
        <ExpandedView input={{ questions: [{ question: text, header: '', options: [{ label: text, description: text }], multiSelect: false }] }} />,
      )
      expect(container.textContent).toBe(`${text}○${text}- ${text}`)
      expect(container.querySelector('em, strong, ul, ol, li, hr, h1, h2, h3, h4, h5, h6, blockquote, pre, p, code, a')).toBeNull()
    })
  })
})
