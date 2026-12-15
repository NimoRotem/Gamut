/**
 * Validation for the container settings that reach container CLI commands.
 *
 * settings.container.agentImage and settings.container.resourceLimits.memory
 * end up as arguments of `docker`/`podman`/`nerdctl`/`container` invocations,
 * several of which run through a shell (exec on every platform, spawn with
 * `shell: true` on Windows). Constraining both to their documented grammar
 * keeps shell metacharacters out of those commands no matter how the value
 * got into the settings (the settings API, or an older stored value).
 */

// Docker/OCI reference grammar (distribution/reference), which podman,
// nerdctl and Apple's container CLI all follow:
//   reference := name [ ":" tag ] [ "@" digest ]
//   name      := [ domain "/" ] path-component ( "/" path-component )*
//   domain    := host [ ":" port ]   (host: DNS labels or a bracketed IPv6)
const DOMAIN_LABEL = '(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])'
const DOMAIN = `(?:${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})*|\\[[a-fA-F0-9:]+\\])(?::[0-9]+)?`
const PATH_COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*'
const TAG = '[\\w][\\w.-]{0,127}'
const DIGEST = '[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,}'
const IMAGE_REFERENCE_PATTERN = new RegExp(
  `^(?:${DOMAIN}/)?${PATH_COMPONENT}(?:/${PATH_COMPONENT})*(?::${TAG})?(?:@${DIGEST})?$`,
)

/** Docker caps the name at 255 characters; tag and digest add up to ~200 more. */
const MAX_IMAGE_REFERENCE_LENGTH = 512

/** True when `value` is a well-formed container image reference (e.g. `ghcr.io/org/img:1.2.3`, `host:5000/a/b@sha256:…`). */
export function isValidImageReference(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_IMAGE_REFERENCE_LENGTH &&
    IMAGE_REFERENCE_PATTERN.test(value)
  )
}

// A number with an optional binary/decimal unit, case-insensitive: the units
// `docker run --memory` accepts (b, k, m, g, plus kb/mb/gb, ki/mi/gi/kib…)
// and the Kubernetes quantities the platform runtime maps them to (Mi, Gi).
const MEMORY_LIMIT_PATTERN = /^\d+(?:\.\d+)?(?:[kmgtp]i?)?b?$/i

/** True when `value` is a memory limit like `512m`, `4g`, `4Gi` or `1073741824`. */
export function isValidMemoryLimit(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && MEMORY_LIMIT_PATTERN.test(value)
}

/** True when `value` is a usable CPU limit (a positive, finite number). */
export function isValidCpuLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Throw unless `image` is a valid image reference; for call sites that hand it to a shell. */
export function assertValidImageReference(image: string): void {
  if (!isValidImageReference(image)) {
    throw new Error(`Refusing to use invalid container image reference: ${JSON.stringify(image)}`)
  }
}
