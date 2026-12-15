// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@renderer/test/test-utils'
import type { VoiceConnectionView, VoiceModelView, VoiceModelsView } from '@shared/lib/voice/connection-types'
import { VoiceConnectionModels } from './voice-connection-models'

const requests: Array<{ path: string; method: string; body?: unknown }> = []

vi.mock('@renderer/lib/api', () => ({
  apiFetch: vi.fn(async (path: string, init?: RequestInit) => {
    requests.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (init?.method === 'DELETE') return new Response(JSON.stringify({ error: 'Could not remove the folder.' }), { status: 500 })
    return new Response(JSON.stringify({}))
  }),
}))

const model = (id: string, role: 'stt' | 'tts', label: string, installed: boolean): VoiceModelView => ({
  id, role, label, installed,
  description: `${label}.`,
  downloadBytes: 464e6,
  installedBytes: 640e6,
  languageSummary: 'English',
  license: { name: 'NVIDIA Open Model License', url: 'https://example.com/license' },
})

function local(models: Partial<VoiceModelsView> = {}): VoiceConnectionView & { models: VoiceModelsView } {
  return {
    id: 'local',
    name: 'Local',
    roles: { stt: { ready: true }, tts: { ready: true } },
    models: {
      models: [
        model('nemotron-en', 'stt', 'Nemotron Speech (English)', true),
        model('nemotron-multilingual', 'stt', 'Nemotron 3.5', true),
        model('pocket-tts', 'tts', 'Pocket TTS', true),
      ],
      downloads: [],
      sttModel: 'nemotron-en',
      runtime: 'Runs on the CPU, 2 threads per model.',
      ...models,
    },
  }
}

const writes = () => requests.filter((request) => request.method !== 'GET')

describe('VoiceConnectionModels', () => {
  beforeEach(() => {
    requests.length = 0
  })

  it('picks the dictation model with radios, saved on the connection', async () => {
    renderWithProviders(<VoiceConnectionModels connection={local()} />)
    const radios = screen.getAllByRole('radio')
    expect(screen.getByRole('radiogroup', { name: 'Dictation model' })).toBeTruthy()
    // One radio per speech-to-text model; text-to-speech models have none.
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual(['true', 'false'])
    expect(screen.getByText('Runs on the CPU, 2 threads per model.')).toBeInTheDocument()

    fireEvent.click(radios[1])
    await waitFor(() => expect(writes()).toEqual([{ path: '/api/voice/connections/local', method: 'PUT', body: { sttModel: 'nemotron-multilingual' } }]))
  })

  it('cannot pick a model that is not downloaded', () => {
    renderWithProviders(<VoiceConnectionModels connection={local({ models: [model('nemotron-en', 'stt', 'Nemotron Speech (English)', true), model('nemotron-multilingual', 'stt', 'Nemotron 3.5', false)] })} />)
    const notDownloaded = screen.getAllByRole('radio')[1]
    expect(notDownloaded.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(notDownloaded)
    fireEvent.keyDown(notDownloaded, { key: ' ' })
    expect(writes()).toEqual([])
  })

  it('opening the licence link does not change the choice', () => {
    renderWithProviders(<VoiceConnectionModels connection={local()} />)
    fireEvent.click(screen.getAllByRole('link', { name: /NVIDIA Open Model License/ })[1])
    expect(writes()).toEqual([])
  })

  it('downloads, cancels and deletes through the connection\'s model routes', async () => {
    renderWithProviders(<VoiceConnectionModels connection={local({
      models: [model('nemotron-en', 'stt', 'Nemotron Speech (English)', true), model('supertonic', 'tts', 'Supertonic', false), model('kokoro', 'tts', 'Kokoro', false)],
      downloads: [{ model: 'kokoro', state: 'running', phase: 'downloading', completedBytes: 232e6, totalBytes: 464e6 }],
    })} />)
    expect(screen.getByRole('progressbar', { name: 'Downloading Kokoro' })).toHaveAttribute('aria-valuenow', '50')
    expect(screen.getByText('Downloading 232 MB of 464 MB')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() => expect(writes()).toEqual([{ path: '/api/voice/connections/local/models/supertonic/download', method: 'POST' }]))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel downloading Kokoro' }))
    await waitFor(() => expect(writes()).toContainEqual({ path: '/api/voice/connections/local/models/kokoro/download', method: 'DELETE' }))
  })

  it('says why a request was refused', async () => {
    renderWithProviders(<VoiceConnectionModels connection={local()} />)
    fireEvent.click(screen.getAllByRole('button', { name: /Delete Nemotron Speech/ })[0])
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not remove the folder.')
    expect(writes()).toEqual([{ path: '/api/voice/connections/local/models/nemotron-en', method: 'DELETE' }])
  })
})
