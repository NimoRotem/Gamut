/**
 * Bundled in place of every container runner but Cloudflare's (wrangler `alias`): Docker, Podman,
 * Apple container, Lima, WSL2, Kubernetes, Lambda MicroVM and the test runner. A Worker offers only
 * `cloudflare-container` (offersRuntime), so client-factory never picks one of these; here each is a
 * runner that is never eligible, available or running, and every other call throws.
 */
const unavailable = () => new Error('This container runner is not available on Cloudflare')

class UnavailableRunner {
  static isEligible(): boolean {
    return false
  }

  static async isAvailable(): Promise<boolean> {
    return false
  }

  static async isRunning(): Promise<boolean> {
    return false
  }

  static async reconcileRuntimeState(): Promise<boolean> {
    return false
  }

  constructor(..._args: unknown[]) {
    throw unavailable()
  }
}

function unavailableCall(): never {
  throw unavailable()
}

async function nothingToStop(): Promise<void> {}

export {
  UnavailableRunner as DockerContainerClient,
  UnavailableRunner as PodmanContainerClient,
  UnavailableRunner as AppleContainerClient,
  UnavailableRunner as LimaContainerClient,
  UnavailableRunner as WSL2ContainerClient,
  UnavailableRunner as PlatformK8sRuntimeClient,
  UnavailableRunner as LambdaMicroVmRuntimeClient,
  UnavailableRunner as MockContainerClient,
  UnavailableRunner as SimpleTextResponseScenario,
  unavailableCall as ensureAppleContainerReady,
  unavailableCall as ensureLimaReady,
  unavailableCall as ensureWSL2Ready,
  unavailableCall as getNerdctlWrapperPath,
  unavailableCall as getWSL2NerdctlWrapperPath,
  unavailableCall as getLimaHome,
  unavailableCall as getLimactlPath,
  unavailableCall as limactlCommand,
  nothingToStop as stopAppleContainerRuntime,
  nothingToStop as stopLimaVm,
  nothingToStop as stopWSL2Distro,
  nothingToStop as killWSL2PullProcesses,
}

export const LIMA_VM_NAME = 'superagent'
