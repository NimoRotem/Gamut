import type { ComposerAutoModel } from './composer-options'

/** What a composer's model trigger reads: "Auto" until it has picked, then the model, which the "Auto selected" tag goes with. */
export function autoModelLabel(
  auto: ComposerAutoModel | undefined,
  modelLabel: string | undefined,
): { label: string | undefined; picked: boolean } {
  if (!auto?.selected) return { label: modelLabel, picked: false }
  return auto.tier === null ? { label: 'Auto', picked: false } : { label: modelLabel, picked: true }
}
