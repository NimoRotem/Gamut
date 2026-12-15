/** `4g` as `4 GB`; a form this does not know is shown as it is. */
function formatMemory(memory: string): string {
  const match = /^(\d+(?:\.\d+)?)([mg])$/i.exec(memory)
  if (!match) return memory
  return `${match[1]} ${match[2].toLowerCase() === 'g' ? 'GB' : 'MB'}`
}

/** What a resource level gives an agent, e.g. `2 CPUs · 4 GB`. */
export function formatResourceSize(level: { cpu: number; memory: string }): string {
  return `${level.cpu} ${level.cpu === 1 ? 'CPU' : 'CPUs'} · ${formatMemory(level.memory)}`
}
