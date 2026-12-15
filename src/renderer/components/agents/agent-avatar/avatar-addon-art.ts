import type { AgentAvatarShape } from '@shared/lib/types/agent-avatar'

// Drawn in hundredths of the orb diameter, about the point where the item
// sits on the rim. The very same outline cuts its clearance out of the gem.
type Position = readonly [x: number, y: number, tilt: number]
interface Fit {
  round: Position
  peak: Position
  pill: Position
}

const hat: Fit = { round: [31, 16, -22], peak: [41, 21, -22], pill: [31, 27, -10] }
const tallHat: Fit = { ...hat, round: [31, 20, -22] }

interface Artwork {
  fit: Fit
  /** Lettering can tilt either way but must never be reflected. */
  lettering?: boolean
  outline: string
  fill: string
  details: string
}

const artwork = {
  santa: {
    fit: hat,
    outline: 'M-21 -5 Q-19 -18 -29 -13 A7 7 0 1 1 -37 -14 Q-22 -41 -5 -29 Q8 -22 19 -6 Q26 -5 24 2 Q23 8 16 7 Q0 4 -16 7 Q-26 9 -25 0 Q-25 -4 -21 -5Z',
    fill: '#e51f3e',
    details: `
      <path fill="#ff5051" d="M-32 -17 Q-20 -34 -8 -26 Q3 -20 10 -9 Q-5 -11 -14 -8 Q-15 -23 -32 -17"/>
      <path fill="#ae1233" d="M-21 -5 L-23 -14 Q-19 -16 -13 -18 Q-17 -12 -15 -5"/>
      <circle cx="-34" cy="-8" r="7" fill="#edf4ff"/>
      <circle cx="-35" cy="-10" r="5" fill="#fff"/>
      <path fill="#d1dcec" d="M-21 -5 Q0 -10 19 -6 Q26 -5 24 2 Q23 8 16 7 Q0 4 -16 7 Q-26 9 -25 0 Q-25 -4 -21 -5"/>
      <path fill="#fff" d="M-20 -5 Q0 -10 19 -6 Q25 -5 23 0 Q22 4 16 3 Q0 0 -17 4 Q-25 5 -24 -1 Q-24 -4 -20 -5"/>`,
  },
  beanie: {
    fit: tallHat,
    outline: 'M-21 -6 Q-21 -24 -7 -28 A8 8 0 1 1 7 -28 Q21 -24 21 -6 Q26 -5 25 3 Q25 8 18 7 Q0 5 -18 7 Q-25 8 -25 3 Q-26 -5 -21 -6Z',
    fill: '#078574',
    details: `
      <circle cy="-32" r="8" fill="#ffbd32"/>
      <circle cx="-2" cy="-34" r="5" fill="#ffe389"/>
      <path fill="#11b797" d="M-21 -6 Q-20 -27 -4 -27 Q6 -27 9 -7"/>
      <path fill="none" stroke="#fff7d6" stroke-width="5" d="M-19 -14 Q0 -19 19 -14"/>
      <path fill="#ffbc38" d="M-21 -6 Q0 -9 21 -6 Q26 -5 25 3 Q25 8 18 7 Q0 5 -18 7 Q-25 8 -25 3 Q-26 -5 -21 -6"/>
      <path stroke="#ffdf78" stroke-width="4" d="M-17 -4V5 M-9 -5V4 M-1 -5V4 M7 -5V4 M15 -4V5"/>`,
  },
  carrot: {
    fit: { round: [24, 43, -4], peak: [31, 43, -4], pill: [24, 43, -4] },
    outline: 'M-31 -3 Q-36 -5 -32 -8 Q-18 -12 1 -11 A11 11 0 0 1 0 11 Q-14 6 -31 -3Z',
    fill: '#ef6614',
    details: `
      <path fill="#ffab22" d="M-32 -7 Q-18 -12 1 -11 Q7 -10 8 -3 Q-2 3 -32 -7"/>
      <path stroke="#bd4811" stroke-width="2.8" stroke-linecap="round" d="M-4 -9l-1 6 M-13 2l1 -4 M-21 -8v3"/>
      <path stroke="#ffe28c" stroke-width="3" stroke-linecap="round" d="M1 -7q3 0 4 3"/>`,
  },
  antlers: {
    fit: { round: [50, 14, -4], peak: [50, 24, 0], pill: [50, 25, -3] },
    outline: `
      M-7 1 Q-7.5 -4.5 -13 -7.5 Q-8.5 -11 -8.5 -17 Q-8.5 -22.5 -14 -22.5 Q-17 -21.5 -17 -18 Q-17 -14 -20 -13 Q-24 -15.5 -25 -26 Q-26 -31 -31 -29 Q-35.5 -27.5 -32.5 -17 Q-37 -18 -38.5 -20.5 Q-42 -25 -45.5 -21.5 Q-49 -16.5 -42 -12 Q-35.5 -7.5 -29 -8.5 Q-15.5 -1.5 -15.5 4.5 Q-12 10.5 -7 6Z
      M7 1 Q7.5 -4.5 13 -7.5 Q8.5 -11 8.5 -17 Q8.5 -22.5 14 -22.5 Q17 -21.5 17 -18 Q17 -14 20 -13 Q24 -15.5 25 -26 Q26 -31 31 -29 Q35.5 -27.5 32.5 -17 Q37 -18 38.5 -20.5 Q42 -25 45.5 -21.5 Q49 -16.5 42 -12 Q35.5 -7.5 29 -8.5 Q15.5 -1.5 15.5 4.5 Q12 10.5 7 6Z`,
    fill: '#aa5628',
    details: `
      <g fill="none" stroke="#efad59" stroke-linecap="round" stroke-width="4">
        <path id="antler" d="M-9.5 2.5Q-13 -4.5 -23 -10.5Q-28.5 -14 -29 -26 M-20 -7.5Q-12 -10.5 -13 -19 M-29 -12 Q-39.5 -12 -44 -19"/>
        <use href="#antler" transform="scale(-1 1)"/>
      </g>`,
  },
  year2027: {
    fit: { round: [45, 13, -8], peak: [47, 19, -8], pill: [43, 24, -6] },
    lettering: true,
    outline: 'M-31 -16H31Q40 -16 40 -7V7Q40 16 31 16H-31Q-40 16 -40 7V-7Q-40 -16 -31 -16Z',
    fill: '#292348',
    details: `
      <path fill="#ffcb32" d="M-24 -18 L-26 -24 L-32 -26 L-26 -28 L-24 -33 L-22 -28 L-16 -26 L-22 -24Z M19 -18 L17 -23 L12 -25 L17 -27 L19 -32 L21 -27 L26 -25 L21 -23Z"/>
      <g fill="none" stroke="#ffdb56" stroke-width="4.7" stroke-linecap="round" stroke-linejoin="round">
        <path id="two" d="M-31 -5C-30 -12 -19 -11 -19 -5Q-19 -2 -23 1L-31 9H-19"/>
        <rect x="-14" y="-9.5" width="12" height="19" rx="6"/>
        <use href="#two" x="34"/>
        <path d="M20 -9H32L24 9"/>
      </g>`,
  },
  party: {
    fit: tallHat,
    outline: 'M-19 0 L-5 -29 A6 6 0 1 1 5 -29 L19 0 Q20 6 0 6 Q-20 6 -19 0Z',
    fill: '#7337dc',
    details: `
      <path fill="#a46cff" d="M-19 0 L-3 -32 L6 5 Q-20 6 -19 0"/>
      <path fill="#ffe066" d="M-14 -10 L8 -22 L11 -16 L-18 -1Z M-4 6 L15 -9 L18 -3 L6 6Z"/>
      <circle cy="-33" r="6.5" fill="#ff526d"/>
      <circle cx="-2" cy="-35" r="3" fill="#ffac93"/>`,
  },
  crown: {
    fit: hat,
    outline: 'M-19 5 L-25 -21 Q-26 -25 -22 -23 L-10 -14 L-2 -29 Q0 -32 2 -29 L10 -14 L22 -23 Q26 -25 25 -21 L19 5 Q0 2 -19 5Z',
    fill: '#ec8e0b',
    details: `
      <path fill="#ffda46" d="M-18 0 L-24 -22 L-10 -13 L0 -30 L10 -13 L24 -22 L17 0 Q0 -3 -18 0"/>
      <path fill="#fff09a" d="M-24 -22 L-10 -13 L0 -30 L-6 -6 L-18 -4Z"/>
      <path fill="#ec315d" d="M0 -16 L5 -10 L0 -4 L-5 -10Z"/>`,
  },
  topHat: {
    fit: hat,
    outline: 'M-17 -4 L-20 -28 Q-20 -34 0 -34 Q20 -34 20 -28 L17 -4 L24 -5 Q30 -5 28 1 Q25 7 0 7 Q-25 7 -28 1 Q-30 -5 -24 -5Z',
    fill: '#363058',
    details: `
      <path fill="#645c94" d="M-16 -28 Q-8 -30 -3 -29 L-4 -5 L-13 -5Z"/>
      <path fill="#feb932" d="M-18 -15 Q0 -12 18 -15 L17 -6 Q0 -2 -17 -6Z"/>
      <path fill="#ffef93" d="M-7 -14 L0 -13 L-4 -4 L-12 -5Z"/>
      <path fill="#716693" d="M-26 -3 Q0 0 26 -3 Q10 5 -26 -3"/>`,
  },
} satisfies Record<string, Artwork>

export interface AvatarAddon {
  item: keyof typeof artwork
  side: 'left' | 'right'
}

// Keep the lower right free even on the 28px search orb with a 14px @ badge.
// Narrow peaks need the brim closer to the middle, pills have a lower brow.
function placement({ item, side }: AvatarAddon, shape: AgentAvatarShape) {
  const { fit, lettering }: Artwork = artwork[item]
  const [x, y, tilt] = shape === 'triangle' || shape === 'diamond' ? fit.peak : shape === 'pill' ? fit.pill : fit.round
  const right = side === 'right'
  const anchor = right ? 100 - x : x
  const reflection = right && !lettering ? ' scale(-1 1)' : ''
  return {
    left: anchor - 50,
    transform: `translate(${anchor} ${y}) rotate(${right ? -tilt : tilt})${reflection}`,
  }
}

function svgImage(viewBox: string, content: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" preserveAspectRatio="none">${content}</svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}

/** Static SVGs. No frame callbacks, measurements, or live filters. */
export function addonImages(addon: AvatarAddon, shape: AgentAvatarShape) {
  const { outline, fill, details } = artwork[addon.item]
  const { left, transform } = placement(addon, shape)
  const path = `<path d="${outline}" stroke-linejoin="round"`
  // Center the image on its anchor, leaving room for overhang on either side.
  const image = svgImage(`${left} -25 100 100`,
    `<g transform="${transform}">${path} fill="${fill}" stroke="#292441" stroke-opacity=".32" stroke-width="2.5"/>${details}</g>`)
  const mask = svgImage('0 0 100 100', `
    <mask id="cut">
      <rect width="100" height="100" fill="white"/>
      ${path} transform="${transform}" stroke="black" stroke-width="9"/>
    </mask>
    <rect width="100" height="100" mask="url(#cut)"/>`)
  return { image, mask, left: `${left}%` }
}
