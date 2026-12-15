import path from 'path'
import { app, utilityProcess } from 'electron'
import type { VoiceWorkerLauncher } from '@shared/lib/voice/local/worker-host'

/**
 * The desktop app runs the voice worker as an Electron utility process: a
 * Node process of Electron's own, which the App Sandbox lets the app start
 * and which inherits the sandbox. electron-vite emits `voice-worker.js`
 * beside `main.js`; in a package both are in app.asar, read like Node does.
 */
export const electronVoiceWorkerLauncher: VoiceWorkerLauncher = {
  entry: () => ({ file: path.join(app.getAppPath(), 'dist', 'main', 'voice-worker.js'), execArgv: ['--expose-gc'] }),
  start(file, execArgv, env) {
    const child = utilityProcess.fork(file, [], { execArgv, env, serviceName: 'Gamut Voice', stdio: 'inherit' })
    return {
      post: (message) => child.postMessage(message),
      kill: () => { child.kill() },
      onMessage: (cb) => child.on('message', cb),
      onExit: (cb) => child.on('exit', cb),
    }
  },
}
