// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders as render } from '@renderer/test/test-utils'
import { QuestionRequestItem } from './request'

const mockApiFetch = vi.fn()
vi.mock('@renderer/lib/api', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}))

const singleQuestion = [
  {
    question: 'Which database?',
    header: 'DB',
    options: [
      { label: 'PostgreSQL', description: 'Relational database' },
      { label: 'MongoDB', description: 'Document database' },
    ],
    multiSelect: false,
  },
]

const multiQuestion = [
  {
    question: 'Which features?',
    header: 'Features',
    options: [
      { label: 'Auth', description: 'User authentication' },
      { label: 'API', description: 'REST API endpoints' },
      { label: 'WebSocket', description: 'Real-time communication' },
    ],
    multiSelect: true,
  },
]

const twoQuestions = [
  ...singleQuestion,
  {
    question: 'Which cloud provider?',
    header: 'Cloud',
    options: [
      { label: 'AWS', description: 'Amazon Web Services' },
      { label: 'GCP', description: 'Google Cloud Platform' },
    ],
    multiSelect: false,
  },
]

const defaultProps = {
  toolUseId: 'tu-1',
  sessionId: 's-1',
  agentSlug: 'my-agent',
  onComplete: vi.fn(),
}

describe('QuestionRequestItem', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders question text and options', () => {
    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )
    expect(screen.getByText('Which database?')).toBeInTheDocument()
    expect(screen.getByText('PostgreSQL')).toBeInTheDocument()
    expect(screen.getByText('MongoDB')).toBeInTheDocument()
    // "Other" is now a textarea with placeholder instead of a visible label
    expect(screen.getByPlaceholderText('Type something else')).toBeInTheDocument()
  })

  it('renders option descriptions', () => {
    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )
    expect(screen.getByText('Relational database')).toBeInTheDocument()
    expect(screen.getByText('Document database')).toBeInTheDocument()
  })

  it('renders the question text in the header', () => {
    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )
    expect(screen.getByText('Which database?')).toBeInTheDocument()
  })

  it('submit button is disabled when nothing is selected', () => {
    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )
    const submitButton = screen.getByTestId('question-submit-btn')
    expect(submitButton).toBeDisabled()
  })

  it('single select: selects an option and submits', async () => {
    const user = userEvent.setup()
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: () => ({}) })

    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )

    // Select PostgreSQL
    await user.click(screen.getByText('PostgreSQL'))

    // Submit
    await user.click(screen.getByTestId('question-submit-btn'))

    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledWith(
        '/api/agents/my-agent/sessions/s-1/answer-question',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('PostgreSQL'),
          signal: expect.any(AbortSignal),
        })
      )
    })

    await waitFor(() => {
      expect(screen.getByText('Answered')).toBeInTheDocument()
    })
    expect(defaultProps.onComplete).toHaveBeenCalled()
  })

  it('multi select: selects multiple options', async () => {
    const user = userEvent.setup()
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: () => ({}) })

    render(
      <QuestionRequestItem {...defaultProps} questions={multiQuestion} />
    )

    // Select Auth and API
    await user.click(screen.getByText('Auth'))
    await user.click(screen.getByText('API'))

    await user.click(screen.getByTestId('question-submit-btn'))

    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('Auth, API'),
        })
      )
    })
  })

  it('"Other" textarea is always visible', () => {
    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )

    const textarea = screen.getByPlaceholderText('Type something else')
    expect(textarea).toBeInTheDocument()
  })

  it('typing in "Other" textarea auto-selects the Other option', async () => {
    const user = userEvent.setup()
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: () => ({}) })

    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )

    const textarea = screen.getByPlaceholderText('Type something else')
    await user.type(textarea, 'SQLite')
    await user.click(screen.getByTestId('question-submit-btn'))

    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('SQLite'),
        })
      )
    })
  })

  it('"Other" textarea value is submitted', async () => {
    const user = userEvent.setup()
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: () => ({}) })

    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )

    // Focus the textarea to auto-select "Other"
    const textarea = screen.getByPlaceholderText('Type something else')
    await user.click(textarea)
    await user.type(textarea, 'SQLite')
    await user.click(screen.getByTestId('question-submit-btn'))

    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('SQLite'),
        })
      )
    })
  })

  it('Cmd-Enter in "Other" textarea submits on the last question', async () => {
    const user = userEvent.setup()
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: () => ({}) })

    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )

    const textarea = screen.getByPlaceholderText('Type something else')
    await user.click(textarea)
    await user.type(textarea, 'SQLite')
    await user.keyboard('{Meta>}{Enter}{/Meta}')

    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('SQLite'),
        })
      )
    })
  })

  it('Cmd-Enter in "Other" textarea advances to the next question', async () => {
    const user = userEvent.setup()
    render(
      <QuestionRequestItem {...defaultProps} questions={twoQuestions} />
    )

    // Answer the first question via the "Other" textarea, then Cmd-Enter
    const textarea = screen.getByPlaceholderText('Type something else')
    await user.click(textarea)
    await user.type(textarea, 'SQLite')
    await user.keyboard('{Meta>}{Enter}{/Meta}')

    // Advances to the second question rather than submitting
    expect(screen.getByText('Which cloud provider?')).toBeInTheDocument()
    expect(mockApiFetch).not.toHaveBeenCalled()
  })

  it('multi-question: requires all questions to be answered', async () => {
    const user = userEvent.setup()
    render(
      <QuestionRequestItem {...defaultProps} questions={twoQuestions} />
    )

    // Only answer first question
    await user.click(screen.getByText('PostgreSQL'))

    // With multi-question, first page shows "Next" button, not "Submit"
    const nextButton = screen.getByTestId('question-next-btn')
    expect(nextButton).not.toBeDisabled()

    // Go to next question
    await user.click(nextButton)

    // Now on second question, Submit should be disabled since it's unanswered
    const submitButton = screen.getByTestId('question-submit-btn')
    expect(submitButton).toBeDisabled()

    // Answer second question
    await user.click(screen.getByText('AWS'))
    expect(submitButton).not.toBeDisabled()
  })

  it('decline sends decline request', async () => {
    const user = userEvent.setup()
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: () => ({}) })

    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )

    await user.click(screen.getByTestId('question-decline-btn'))

    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"decline":true'),
        })
      )
    })

    await waitFor(() => {
      expect(screen.getByText('Declined')).toBeInTheDocument()
    })
  })

  it.each([
    ['a typed reason', 'Ask me tomorrow', 'Ask me tomorrow'],
    ['no reason', '', undefined],
  ])('declining with %s sends what the person typed and nothing in its place', async (_label, typed, sent) => {
    const user = userEvent.setup()
    mockApiFetch.mockResolvedValueOnce({ ok: true, json: () => ({}) })
    render(<QuestionRequestItem {...defaultProps} questions={singleQuestion} />)

    await user.click(screen.getByTestId('question-decline-btn-chevron'))
    if (typed) await user.type(screen.getByTestId('question-decline-btn-reason-input'), typed)
    await user.click(screen.getByTestId('question-decline-btn-reason-submit'))

    await waitFor(() => expect(mockApiFetch).toHaveBeenCalled())
    const body = JSON.parse(mockApiFetch.mock.calls.at(-1)![1].body)
    expect(body.decline).toBe(true)
    expect(body.declineReason).toBe(sent)
  })

  it('shows error on API failure', async () => {
    const user = userEvent.setup()
    mockApiFetch.mockResolvedValueOnce({
      ok: false,
      json: () => Promise.resolve({ error: 'Server error' }),
    })

    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )

    await user.click(screen.getByText('PostgreSQL'))
    await user.click(screen.getByTestId('question-submit-btn'))

    await waitFor(() => {
      // RequestError prefixes "Error: " before the message
      expect(screen.getByText(/Server error/)).toBeInTheDocument()
    })
  })

  it('shows the current question text in the header for multi-question stacks', () => {
    render(
      <QuestionRequestItem {...defaultProps} questions={twoQuestions} />
    )
    // First question is shown by default
    expect(screen.getByText('Which database?')).toBeInTheDocument()
  })

  it('shows the question text in the header for a single question', () => {
    render(
      <QuestionRequestItem {...defaultProps} questions={singleQuestion} />
    )
    expect(screen.getByText('Which database?')).toBeInTheDocument()
  })

  describe('inline Markdown', () => {
    const markdownQuestion = [
      {
        question: 'Run `dream` **every night**, or *never*? See [the schedule docs](https://example.com/schedules) or https://example.com/help',
        header: 'Schedule',
        options: [
          { label: '**Nightly** at `03:00`', description: 'Runs as `0 3 * * *`, *after* backups. See [cron help](https://example.com/cron)' },
          { label: 'Cron 0 3 * * *', description: 'Cron 0 */6 * * *' },
        ],
        multiSelect: false,
      },
    ]

    // What agents really write that is not Markdown, though it starts or reads like it.
    const writtenAsIs = [
      'Cron 0 3 * * *',
      'Cron 0 */6 * * *',
      '* * *',
      '3. Third option',
      '- none',
      '#1 priority',
      '> 10 items',
      'snake_case_name',
    ]
    const markdownOnlyElements = 'em, strong, ul, ol, li, hr, h1, h2, h3, h4, h5, h6, blockquote, pre, p'

    it('draws inline code, bold, italic and links in the question', () => {
      render(<QuestionRequestItem {...defaultProps} questions={markdownQuestion} />)
      const card = screen.getByTestId('question-request')

      expect(within(card).getByText('dream').tagName).toBe('CODE')
      expect(within(card).getByText('every night').tagName).toBe('STRONG')
      expect(within(card).getByText('never').tagName).toBe('EM')
      const link = within(card).getByRole('link', { name: 'the schedule docs' })
      expect(link).toHaveAttribute('href', 'https://example.com/schedules')
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
      expect(within(card).getByRole('link', { name: 'https://example.com/help' })).toHaveAttribute('href', 'https://example.com/help')
    })

    it('draws inline code, bold and italic in option labels and descriptions', () => {
      render(<QuestionRequestItem {...defaultProps} questions={markdownQuestion} />)
      const option = screen.getAllByRole('radio')[0].closest('label')!

      expect(within(option).getByText('Nightly').tagName).toBe('STRONG')
      expect(within(option).getByText('03:00').tagName).toBe('CODE')
      expect(within(option).getByText('0 3 * * *').tagName).toBe('CODE')
      expect(within(option).getByText('after').tagName).toBe('EM')
      expect(option.textContent).toBe('Nightly at 03:00Runs as 0 3 * * *, after backups. See cron help (https://example.com/cron)')
    })

    // An anchor inside the option's <label> stays out (see request-item-shell-links.test.tsx),
    // so a link there reads as its text and where it points.
    it('shows a Markdown link in an option as text', () => {
      render(<QuestionRequestItem {...defaultProps} questions={markdownQuestion} />)
      const option = screen.getAllByRole('radio')[0].closest('label')!

      expect(option.querySelector('a')).toBeNull()
      expect(option.textContent).toContain('See cron help (https://example.com/cron)')
    })

    it.each(writtenAsIs)('shows %j exactly as written in the question, a label and a description', (text) => {
      const question = [{ question: text, header: 'H', options: [{ label: text, description: text }], multiSelect: false }]
      render(<QuestionRequestItem {...defaultProps} questions={question} />)
      const card = screen.getByTestId('question-request')

      expect(within(card).getAllByText(text)).toHaveLength(3)
      expect(card.querySelector(markdownOnlyElements)).toBeNull()
      expect(card.querySelector('code, a')).toBeNull()
    })

    it('keeps line breaks in the question and in a description', () => {
      const question = [{
        question: 'First line\n\n- none\n3. Third option',
        header: 'H',
        options: [{ label: 'Pick', description: 'Line one\nLine two with `code`' }],
        multiSelect: false,
      }]
      render(<QuestionRequestItem {...defaultProps} questions={question} />)

      const title = screen.getByText(/First line/)
      expect(title.textContent).toBe('First line\n\n- none\n3. Third option')
      expect(title).toHaveClass('whitespace-pre-line')
      const description = screen.getByText(/Line one/)
      expect(description.textContent).toBe('Line one\nLine two with code')
      expect(description).toHaveClass('whitespace-pre-line')
    })

    it('draws inline Markdown in the read-only list of the other questions', () => {
      const questions = [
        markdownQuestion[0],
        { ...markdownQuestion[0], question: 'Keep `logs` for **30 days**?\n3. Third option https://example.com/retention' },
      ]
      render(<QuestionRequestItem {...defaultProps} questions={questions} readOnly />)

      const other = screen.getByText(/Keep/)
      expect(other.tagName).toBe('P')
      expect(other.textContent).toBe('Keep logs for 30 days?\n3. Third option https://example.com/retention')
      expect(within(other).getByText('logs').tagName).toBe('CODE')
      expect(within(other).getByText('30 days').tagName).toBe('STRONG')
      expect(within(other).getByRole('link')).toHaveAttribute('href', 'https://example.com/retention')
      expect(other.querySelector('ol, li')).toBeNull()
    })

    it('submits the raw label and question, Markdown symbols included', async () => {
      const user = userEvent.setup()
      mockApiFetch.mockResolvedValueOnce({ ok: true, json: () => ({}) })
      render(<QuestionRequestItem {...defaultProps} questions={markdownQuestion} />)

      const [nightly] = screen.getAllByRole('radio')
      await user.click(screen.getByText('Nightly'))
      expect(nightly).toBeChecked()
      await user.click(screen.getByTestId('question-submit-btn'))

      await waitFor(() => expect(mockApiFetch).toHaveBeenCalled())
      const body = JSON.parse(mockApiFetch.mock.calls[0][1].body as string)
      expect(body).toEqual({
        toolUseId: 'tu-1',
        answers: { [markdownQuestion[0].question]: '**Nightly** at `03:00`' },
      })
    })

    it('still draws a question whose text or label is missing', () => {
      const malformed = [{ header: 'H', options: [{ label: 7, description: 'Seven' }], multiSelect: false }] as unknown as typeof singleQuestion
      render(<QuestionRequestItem {...defaultProps} questions={malformed} />)
      expect(screen.getByText('7')).toBeInTheDocument()
      expect(screen.getByText('Seven')).toBeInTheDocument()
    })
  })
})
