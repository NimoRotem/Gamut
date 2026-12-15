import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Loader2, Mic, RefreshCw, Square } from 'lucide-react'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { MicrophonePermissionHelp } from '@renderer/components/ui/microphone-permission-help'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { acquireMicStream } from '@renderer/lib/voice/shared/audio-capture'
import {
  checkMicrophonePermission,
  isMicrophonePermissionRefusal,
  microphonePermissionDenied,
  type MicrophonePermissionIssue,
} from '@renderer/lib/voice/shared/microphone-permission'
import {
  getPreferredMicrophoneDeviceId,
  listMicrophoneDevices,
  setPreferredMicrophoneDeviceId,
  type MicrophoneDeviceOption,
} from '@renderer/lib/voice/shared/microphone-device'
import { subscribeToAmbientFrames } from '@renderer/lib/ambient-frames'
import { SettingRow, SettingsCard, SettingsSection } from './setting-row'

const SYSTEM_DEFAULT = 'system-default'

type TestStatus = 'idle' | 'starting' | 'testing'

interface TestSession {
  stream: MediaStream
  context?: AudioContext
  source?: MediaStreamAudioSourceNode
  /** Stops the level meter's frames. */
  stopFrames?: () => void
}

function microphoneError(error: unknown): string {
  if (!(error instanceof Error) && !(error instanceof DOMException)) return 'Could not start the microphone test.'
  if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
    return 'No microphone is available.'
  }
  if (error.name === 'NotReadableError') {
    return 'The microphone is unavailable or already in use by another application.'
  }
  return error.message
}

export function MicrophoneSettings() {
  const supported = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia
  const [selectedDeviceId, setSelectedDeviceId] = useState(getPreferredMicrophoneDeviceId)
  const [devices, setDevices] = useState<MicrophoneDeviceOption[]>([])
  const [hasEnumerated, setHasEnumerated] = useState(false)
  const [status, setStatus] = useState<TestStatus>('idle')
  const [level, setLevel] = useState(0)
  const [error, setError] = useState<string | MicrophonePermissionIssue | null>(null)
  const [usingFallback, setUsingFallback] = useState(false)
  const sessionRef = useRef<TestSession | null>(null)
  const testRunRef = useRef(0)

  const refreshDevices = useCallback(async () => {
    try {
      setDevices(await listMicrophoneDevices())
    } catch {
      setDevices([])
    } finally {
      setHasEnumerated(true)
    }
  }, [])

  const releaseTest = useCallback(() => {
    const session = sessionRef.current
    if (!session) return
    session.stopFrames?.()
    session.source?.disconnect()
    if (session.context) void session.context.close()
    session.stream.getTracks().forEach((track) => track.stop())
    sessionRef.current = null
  }, [])

  const stopTest = useCallback(() => {
    testRunRef.current += 1
    releaseTest()
    setStatus('idle')
    setLevel(0)
    setUsingFallback(false)
  }, [releaseTest])

  useEffect(() => {
    if (!supported) {
      setHasEnumerated(true)
      return
    }

    void refreshDevices()
    const handleDeviceChange = () => { void refreshDevices() }
    navigator.mediaDevices.addEventListener?.('devicechange', handleDeviceChange)
    return () => navigator.mediaDevices.removeEventListener?.('devicechange', handleDeviceChange)
  }, [refreshDevices, supported])

  useEffect(() => () => {
    testRunRef.current += 1
    releaseTest()
  }, [releaseTest])

  const startTest = async () => {
    const run = ++testRunRef.current
    setStatus('starting')
    setError(null)
    setUsingFallback(false)

    const permissionIssue = await checkMicrophonePermission()
    if (testRunRef.current !== run) return
    if (permissionIssue) {
      setStatus('idle')
      setError(permissionIssue)
      return
    }

    let stream: MediaStream | null = null
    let context: AudioContext | null = null
    let source: MediaStreamAudioSourceNode | null = null

    try {
      stream = await acquireMicStream()
      if (testRunRef.current !== run) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }

      sessionRef.current = { stream }
      context = new AudioContext()
      sessionRef.current.context = context
      if (context.state === 'suspended') await context.resume()
      if (testRunRef.current !== run) {
        releaseTest()
        return
      }

      source = context.createMediaStreamSource(stream)
      sessionRef.current.source = source
      const analyser = context.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)

      const samples = new Uint8Array(analyser.fftSize)
      const updateLevel = () => {
        analyser.getByteTimeDomainData(samples)
        let energy = 0
        for (const sample of samples) {
          const normalized = (sample - 128) / 128
          energy += normalized * normalized
        }
        setLevel(Math.min(1, Math.sqrt(energy / samples.length) * 4))
      }

      // Live while the test runs, focus or not. A meter re-renders on every reading: 30 a second (ambient-frames.ts).
      sessionRef.current.stopFrames = subscribeToAmbientFrames(updateLevel, { kind: 'live', fps: 30 })
      const activeDeviceId = stream.getAudioTracks()[0]?.getSettings().deviceId
      setUsingFallback(!!selectedDeviceId && !!activeDeviceId && activeDeviceId !== selectedDeviceId)
      setStatus('testing')
      await refreshDevices()
    } catch (caught) {
      if (sessionRef.current?.stream === stream) {
        releaseTest()
      } else {
        source?.disconnect()
        if (context) void context.close()
        stream?.getTracks().forEach((track) => track.stop())
      }
      if (testRunRef.current !== run) return
      setStatus('idle')
      setError(!stream && isMicrophonePermissionRefusal(caught) ? microphonePermissionDenied : microphoneError(caught))
    }
  }

  const unavailableSelection = hasEnumerated
    && !!selectedDeviceId
    && !devices.some((device) => device.deviceId === selectedDeviceId)

  return (
    <SettingsSection title="Microphone" data-testid="microphone-settings">
      <SettingsCard>
        <SettingRow
          name="Input device"
          htmlFor="microphone-device"
          right={
            <>
              <Select
                variant="row"
                value={selectedDeviceId ?? SYSTEM_DEFAULT}
                disabled={!supported || status !== 'idle'}
                onValueChange={(value) => {
                  const deviceId = value === SYSTEM_DEFAULT ? null : value
                  setPreferredMicrophoneDeviceId(deviceId)
                  setSelectedDeviceId(deviceId)
                  setError(null)
                }}
              >
                <SelectTrigger id="microphone-device" className="max-w-[280px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SYSTEM_DEFAULT}>System default</SelectItem>
                  {unavailableSelection && selectedDeviceId && (
                    <SelectItem value={selectedDeviceId}>Saved microphone (not currently listed)</SelectItem>
                  )}
                  {devices.map((device) => (
                    <SelectItem key={device.deviceId} value={device.deviceId}>{device.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-8 w-8"
                aria-label="Refresh microphones"
                disabled={!supported || status !== 'idle'}
                onClick={() => { void refreshDevices() }}
              >
                <RefreshCw className="h-4 w-4" />
              </Button>
            </>
          }
        >
          {unavailableSelection && (
            <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-300">
              The saved microphone is not currently listed. The system default will be used if it cannot be opened.
            </p>
          )}
        </SettingRow>

        <SettingRow
          name="Input level"
          right={
            <>
              {status === 'testing' && (
                <div
                  className="h-2 w-32 overflow-hidden rounded-full bg-muted"
                  role="progressbar"
                  aria-label="Microphone input level"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(level * 100)}
                >
                  <div className="h-full bg-primary transition-[width] duration-75" style={{ width: `${Math.max(2, level * 100)}%` }} />
                </div>
              )}
              <Button
                type="button"
                size="sm"
                variant="soft"
                disabled={!supported || status === 'starting'}
                onClick={() => { if (status === 'testing') stopTest(); else void startTest() }}
              >
                {status === 'starting' ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : status === 'testing' ? (
                  <Square className="h-4 w-4 mr-2 fill-current" />
                ) : (
                  <Mic className="h-4 w-4 mr-2" />
                )}
                {status === 'starting' ? 'Starting test...' : status === 'testing' ? 'Stop test' : 'Test microphone'}
              </Button>
            </>
          }
        >
          {usingFallback && (
            <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-300">Testing the system default because the saved microphone is unavailable.</p>
          )}
          {!supported && (
            <p className="mt-2 text-[11px] text-muted-foreground">Microphone access is not supported in this browser.</p>
          )}
        </SettingRow>
      </SettingsCard>

      {error && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>
            {typeof error === 'string' ? error : <MicrophonePermissionHelp issue={error} />}
          </AlertDescription>
        </Alert>
      )}
    </SettingsSection>
  )
}
