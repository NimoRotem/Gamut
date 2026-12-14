import type { Service } from '../../background-work'
import { localModelDownloadTask } from './model-download'
import { voiceWorker } from './worker-host'

/**
 * The Local voice provider's part in the host's lifecycle: the model download
 * task, and the worker process, which starts on first use and is let go here.
 */
export class LocalVoiceService implements Service {
  readonly id = 'local-voice'
  readonly tasks = [localModelDownloadTask]

  stop(): Promise<void> {
    return voiceWorker.stop()
  }
}
