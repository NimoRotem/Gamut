// @vitest-environment jsdom
import { Profiler } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentAvatar, AgentOrbSilhouette } from './agent-avatar'
import { AvatarAddonsProvider, avatarAddonPack, useAvatarAddons } from './avatar-addons'

const agent = { slug: 'ginger', avatar: { color: 'tonal-blue', shape: 'circle' } } as const

function renderedVariants(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>('[data-avatar-addon]')]
    .map(({ dataset }) => [dataset.avatarAddon, dataset.addonSide])
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it.each([
  ['2026-11-30T23:59:59', undefined],
  ['2026-12-01T00:00:00', 'holidays'],
  ['2026-12-27T23:59:59', 'holidays'],
  ['2026-12-28T00:00:00', 'new-year'],
  ['2027-01-02T23:59:59', 'new-year'],
  ['2027-01-03T00:00:00', undefined],
  ['2027-12-25T12:00:00', undefined],
])('selects the pack for local time %s', (date, expected) => {
  expect(avatarAddonPack(new Date(date))?.id).toBe(expected)
})

it.each([
  ['2026-12-20', ['santa', 'beanie', 'carrot', 'antlers']],
  ['2027-01-01', ['year2027', 'party', 'crown', 'topHat']],
] as const)('offers both placements for every item on %s', (date, expected) => {
  const variants = avatarAddonPack(new Date(`${date}T12:00:00`))!.variants
  for (const item of expected) {
    expect(variants).toContainEqual({ item, side: 'left' })
    expect(variants).toContainEqual({ item, side: 'right' })
  }
})

it('assigns by stable slug without an agent list, regardless of name, order or other agents', () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 20) })
  const ginger = { ...agent, name: 'Ginger' }
  const juniper = { ...agent, slug: 'juniper', name: 'Juniper' }
  const view = (...agents: { slug: string; name: string; avatar: typeof agent.avatar }[]) => (
    <AvatarAddonsProvider enabled>
      {agents.map(a => <AgentAvatar key={a.slug} agent={a} size={32} still />)}
    </AvatarAddonsProvider>
  )
  const { container, rerender } = render(view(ginger, juniper))
  const initial = renderedVariants(container)
  expect(initial).toHaveLength(2)
  expect(initial[0]).not.toEqual(initial[1])
  rerender(view(juniper, { ...ginger, name: 'Pepper' }))
  expect(renderedVariants(container)).toEqual([initial[1], initial[0]])
  rerender(view(juniper))
  expect(renderedVariants(container)).toEqual([initial[1]])
})

it('uses a consistent item and side across sizes, leaving inline icons, silhouettes and Team Brain plain', () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 20) })
  const raf = vi.spyOn(window, 'requestAnimationFrame')
  const view = (enabled: boolean) => (
    <AvatarAddonsProvider enabled={enabled}>
      <AgentAvatar agent={agent} size={32} still />
      <AgentAvatar agent={agent} size={39} state="done" still />
      <AgentAvatar agent={agent} size={16} still />
      <AgentOrbSilhouette agent={agent} size={80} />
      <AgentAvatar agent={{ ...agent, teamBrain: { volumeId: 'test' } }} size={32} still />
      <AgentAvatar agent={{ ...agent, teamBrainSettingUp: true }} size={32} still />
    </AvatarAddonsProvider>
  )
  const { container, rerender } = render(view(true))
  const initial = renderedVariants(container)
  expect(initial).toHaveLength(2)
  expect(initial[0]).toEqual(initial[1])
  rerender(view(false))
  expect(renderedVariants(container)).toEqual([])
  rerender(view(true))
  expect(renderedVariants(container)).toEqual(initial)
  expect(raf).not.toHaveBeenCalled()
})

it('withholds the pack until the server supports the preference, then allows opting back in', () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 20) })
  function SettingsProbe() {
    const { pack, enabled } = useAvatarAddons()
    return pack ? <span>{enabled ? 'on' : 'off'}</span> : null
  }
  const view = (enabled: boolean | undefined) => (
    <AvatarAddonsProvider enabled={enabled}>
      <SettingsProbe />
      <AgentAvatar agent={agent} size={32} still />
    </AvatarAddonsProvider>
  )
  const { container, rerender } = render(view(undefined))
  expect(container).toHaveTextContent(/^$/)
  expect(renderedVariants(container)).toHaveLength(0)
  rerender(view(false))
  expect(container).toHaveTextContent('off')
  expect(renderedVariants(container)).toHaveLength(0)
  rerender(view(true))
  expect(container).toHaveTextContent('on')
  expect(renderedVariants(container)).toHaveLength(1)
})

it('does not rerender avatars for clock ticks within the same pack', () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 20) })
  const onRender = vi.fn()
  render(
    <AvatarAddonsProvider enabled>
      <Profiler id="avatar" onRender={onRender}>
        <AgentAvatar agent={agent} size={32} still />
      </Profiler>
    </AvatarAddonsProvider>,
  )
  onRender.mockClear()
  act(() => vi.advanceTimersByTime(60_000))
  expect(onRender).not.toHaveBeenCalled()
})

it('changes packs and expires in an open window, without restarting the orb', () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 27, 23, 59, 45) })
  const { container } = render(
    <AvatarAddonsProvider enabled>
      <AgentAvatar agent={agent} size={32} still />
    </AvatarAddonsProvider>,
  )
  const body = container.querySelector('[data-orb-layer="body"]')!
  const addon = () => body.querySelector('[data-avatar-addon]')?.getAttribute('data-avatar-addon')
  expect(addon()).toBe('carrot')
  act(() => vi.advanceTimersByTime(60_000))
  expect(addon()).toBe('topHat')
  vi.setSystemTime(new Date(2027, 0, 3))
  act(() => document.dispatchEvent(new Event('visibilitychange')))
  expect(addon()).toBeUndefined()
  expect(container.querySelector('[data-orb-layer="body"]')).toBe(body)
})
