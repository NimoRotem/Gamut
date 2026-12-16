import type { CSSProperties } from 'react'

/**
 * The bottom spacer of a create step with nothing below its block (the name
 * and add-ons steps, and the job step without its template roster), against
 * a top spacer of `flex-1`: centred, the same on every step so the header
 * does not jump between them.
 */
export const CREATE_STEP_BOTTOM_SPACER: CSSProperties = { flex: '1 1 0%' }

/**
 * The orb on every create step carries this `view-transition-name`, so a
 * change of step (one view transition, `useCreateAgentFlow`) moves the one
 * orb from its place on the old step to its place on the new, at its new
 * size, instead of swapping one for another. Only the step on screen may
 * render it: two live elements with one name cancel the transition. Its
 * timing is in globals.css.
 */
/**
 * Soft edges for a create step's scroller: content dissolves over 32px
 * instead of clipping at the step's top and at the footer below. Padding of
 * at least 32px at each end keeps at-rest content clear of the bands, so
 * nothing looks faded until it is actually leaving (the job step's roster,
 * the add-ons step's list, whose tiles peek into the bottom band).
 */
export const CREATE_STEP_FADE_MASK =
  'linear-gradient(to bottom, transparent 0, black 32px, black calc(100% - 32px), transparent 100%)'

/** From the top of the add-ons step's content to the top of its channels' third row. */
const THIRD_ROW_OFFSET_PX = 565
/** How much of that row shows above the bottom edge (its fade included). */
const THIRD_ROW_PEEK_PX = 44
/**
 * The space above the header on the steps that scroll a list under it
 * (add-ons, teammates): the scroller's height less the add-ons content above
 * its third row of channels and that row's peek, as a percentage-height
 * spacer (the scroller has a definite height), kept between 1rem and 30% so
 * a short window still shows the header and a tall one does not push it
 * halfway down. The teammates step takes the same space, so the header stays
 * where it is from one to the other.
 */
export const CREATE_STEP_LIST_TOP_SPACE = `clamp(1rem, calc(100% - ${THIRD_ROW_OFFSET_PX + THIRD_ROW_PEEK_PX}px), 30%)`

export const CREATE_AGENT_ORB_TRANSITION = { viewTransitionName: 'create-agent-orb' } as CSSProperties
