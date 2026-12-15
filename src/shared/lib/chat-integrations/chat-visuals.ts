import { Marked, type Token, type Tokens } from 'marked'
import { agents, readWorkspaceFile, WorkspaceFileError, workspaceBasename } from '../agent-actor'
import { UploadTooLargeError } from '../utils/chunked-upload'
import { splitStreamingMarkdown } from '../split-streaming-markdown'
import { getFileExtension } from '../utils/mime'
import { localFilePath } from '../utils/workspace-file-url'
import { fencePage, type FenceKind } from './fence-page'

/** A token, where it sits in its block, and the tokens it sits inside, outermost first. */
interface PlacedToken {
  token: Token
  start: number
  end: number
  parents: Token[]
}

/** A visual's image, given up on at `deadline` (epoch ms). Throws when there is none. */
type Draw = (agentSlug: string, deadline?: number) => Promise<{ data: Buffer; filename: string; alt?: string; workspacePath?: string }>

/** A kind of visual the app draws and a chat shows as an image. */
interface ChatVisual {
  /** This kind's visuals in one settled block, given the block's placed tokens, each with how to draw it.
   * An `after` visual is cut from its text and sent once the block's text is out. */
  match(tokens: PlacedToken[]): Array<{ start: number; end: number; draw: Draw; after?: boolean }>
}

/** A visual with no image for an expected reason (a missing file, a refused source): its source goes out unreported. */
export class NoImageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoImageError'
  }
}

export interface VisualSegment {
  kind: 'visual'
  source: string
  draw: Draw
  /** A list's thumbnail, sent after the list's text. */
  after?: boolean
}

export type ChatSegment = { kind: 'text'; source: string } | VisualSegment

// Raster types chat apps take as photos. SVG and HEIC stay links.
const CHAT_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])
// Chat apps preview photos far below this (Telegram takes photos up to 10 MB). A larger image stays a link, unread.
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024

function isChatImage(filename: string): boolean {
  return CHAT_IMAGE_EXTENSIONS.has(getFileExtension(filename))
}

const chatMarked = new Marked({ async: false, gfm: true })
const isList = (token: Token): token is Tokens.List => token.type === 'list'
const isImage = (token: Token): token is Tokens.Image => token.type === 'image'
const isLink = (token: Token): token is Tokens.Link => token.type === 'link'
const isParagraph = (token: Token): token is Tokens.Paragraph => token.type === 'paragraph'
const isCode = (token: Token): token is Tokens.Code => token.type === 'code'

/**
 * Each token with its range in `block`, in order. One cursor moves past every token,
 * code included, so nothing is found inside an earlier token, and children are found
 * inside their parent. Table cells are not walked: a table cannot be split. Nor is an
 * image's alt text: an image is one visual. A token not contiguous in the block (a
 * blockquote's lines) has no range; its children do.
 */
function place(block: string, tokens: Token[], cursor = { at: 0 }, parents: Token[] = []): PlacedToken[] {
  return tokens.flatMap((token) => {
    const children = isList(token) ? token.items : token.type !== 'table' && !isImage(token) && 'tokens' in token && token.tokens ? token.tokens : []
    const start = block.indexOf(token.raw, cursor.at)
    if (start === -1) return place(block, children, cursor, [...parents, token])
    cursor.at = start
    const inner = place(block, children, cursor, [...parents, token])
    cursor.at = start + token.raw.length
    return [{ token, start, end: cursor.at, parents }, ...inner]
  })
}

/**
 * Where an image can be cut out with valid markdown left on both sides: the image itself in a
 * top-level paragraph, or the whole link it is the only content of. Inside emphasis, a list, a
 * quote, a heading, inline HTML or brackets a later block resolves, a cut would break the
 * markup, so there the image stays as it is.
 */
function imageRange(image: PlacedToken, placed: PlacedToken[]): PlacedToken | null {
  const [paragraph, link, ...deeper] = image.parents
  if (!paragraph || !isParagraph(paragraph) || deeper.length) return null
  const cut = link ? (isLink(link) && link.tokens.length === 1 ? link : null) : image.token
  if (!cut || paragraph.tokens.some(({ type }) => type === 'html')) return null
  const at = paragraph.tokens.indexOf(cut)
  if (paragraph.tokens[at - 1]?.raw.endsWith('[') || paragraph.tokens[at + 1]?.raw.startsWith(']')) return null
  return placed.find(({ token }) => token === cut) ?? null
}

/** A picture among those opening a top-level list item, which the app draws as the item's thumbnails. Cut out, the list stays valid. */
function thumbnailRange(image: PlacedToken): boolean {
  const [list, item, line, ...deeper] = image.parents
  if (!list || !isList(list) || item?.type !== 'list_item' || deeper.length || !line || !('tokens' in line) || !line.tokens) return false
  const content = line.tokens.filter((token) => token.type !== 'text' || token.raw.trim())
  const at = content.indexOf(image.token)
  // An item that is only pictures would leave an empty bullet.
  return at >= 0 && content.slice(0, at).every(({ type }) => type === 'image') && content.some(({ type }) => type !== 'image')
}

/** The segments as markdown again, a thumbnail back as a picture after its list. */
export function segmentsSource(list: ChatSegment[]): string {
  return list.map((segment) => (segment.kind === 'visual' && segment.after ? `\n\n${segment.source}` : segment.source)).join('')
}

/** The workspace path of an image the app draws inline (`createMarkdownUrlTransform`): an absolute `/workspace` or `file:///workspace` path. */
function workspaceImagePath(url: string): string | null {
  const path = localFilePath(url)
  return path?.startsWith('/workspace/') && isChatImage(path) ? path : null
}

async function workspaceImage(agentSlug: string, path: string, alt: string) {
  const data = await readWorkspaceFile((await agents.require(agentSlug)).files, path, MAX_INLINE_IMAGE_BYTES).catch((err: unknown) => {
    // Outside the workspace, not a file, or too large: the link stays, as it did before.
    throw err instanceof WorkspaceFileError || err instanceof UploadTooLargeError ? new NoImageError(err.message) : err
  })
  if (!data) throw new NoImageError('File not found')
  return { data, filename: workspaceBasename(path), alt: alt || undefined, workspacePath: path }
}

const image: ChatVisual = {
  match: (tokens) => tokens.flatMap((placed) => {
    const { token } = placed
    if (!isImage(token)) return []
    const path = workspaceImagePath(token.href)
    if (!path) return []
    const draw = (agentSlug: string) => workspaceImage(agentSlug, path, token.text)
    if (thumbnailRange(placed)) return [{ start: placed.start, end: placed.end, draw, after: true }]
    const range = imageRange(placed, tokens)
    return range ? [{ start: range.start, end: range.end, draw }] : []
  }),
}


// The host waits this long for the container's queue and render, then sends the block as text.
const RENDER_TIMEOUT_MS = 20_000

/** The PNG the owning agent's container draws for a fence. Never wakes the agent. */
async function renderInContainer(agentSlug: string, kind: FenceKind, source: string, deadline = Infinity): Promise<Buffer> {
  const { container } = await agents.require(agentSlug)
  if ((await container.status()).status !== 'running') throw new NoImageError('Agent is not running')
  const wait = Math.min(RENDER_TIMEOUT_MS, deadline - Date.now())
  if (wait <= 0) throw new NoImageError('No time left to render')
  try {
    const response = await container.fetch('/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fencePage(kind, source)),
      signal: AbortSignal.timeout(wait),
    })
    if (!response.ok) {
      const message = `Container could not render ${kind} (HTTP ${response.status})`
      // 422 is the container refusing the source (an invalid diagram): expected, the source goes out.
      throw response.status === 422 ? new NoImageError(message) : new Error(message)
    }
    return Buffer.from(await response.arrayBuffer())
  } catch (err) {
    // The container's queue and render outlasted the wait: expected, the source goes out.
    throw err instanceof Error && err.name === 'TimeoutError' ? new NoImageError(err.message) : err
  }
}

/**
 * A fence the container draws, as the app's `RENDERED_FENCES` and html preview draw it: the language is the
 * info string's first word, any case. Only a top-level fence: cut out of a list or a quote, it would break it.
 */
function fence(kind: FenceKind, languages: string[]): ChatVisual {
  const isFence = (token: Token): token is Tokens.Code => isCode(token) && languages.includes(token.lang?.split(/\s/)[0].toLowerCase() ?? '')
  return {
    match: (tokens) => tokens.flatMap(({ token, start, end, parents }) => (isFence(token) && !parents.length
      ? [{ start, end, draw: async (agentSlug: string, deadline?: number) => ({ data: await renderInContainer(agentSlug, kind, token.text, deadline), filename: `${kind}.png` }) }]
      : [])),
  }
}

const CHAT_VISUALS: ChatVisual[] = [image, fence('mermaid', ['mermaid']), fence('math', ['math']), fence('html', ['html', 'htm'])]

/**
 * Agent markdown as ordered text and visual segments, and the tail left unsplit.
 * The sources and the tail concatenate back to `text`, except that a list's thumbnails
 * follow the list's text. With `settledOnly`, the block still streaming stays in the tail,
 * as the app leaves it unrendered, and so does a list with thumbnails a later block may continue.
 */
export function segments(text: string, { settledOnly }: { settledOnly: boolean }): { segments: ChatSegment[]; tail: string } {
  const split = splitStreamingMarkdown(text)
  const content = (tokens: Token[]) => tokens.filter(({ type }) => type !== 'space')
  // A loose list settles one item per block. A block the lexer takes into the list before it joins that list's block.
  const blocks: Array<{ start: number; end: number; tokens: Token[] }> = []
  for (const source of settledOnly ? split.settled : [...split.settled, split.tail]) {
    const prev = blocks.at(-1)
    const start = text.indexOf(source, prev?.end ?? 0)
    const end = start + source.length
    if (prev && content(prev.tokens).at(-1)?.type === 'list') {
      const joined = chatMarked.lexer(text.slice(prev.start, end))
      if (content(joined).length === content(prev.tokens).length) {
        Object.assign(prev, { end, tokens: joined })
        continue
      }
    }
    blocks.push({ start, end, tokens: chatMarked.lexer(source) })
  }
  const result: ChatSegment[] = []
  // One message per stretch of text, also around a thumbnail cut from it.
  const pushText = (source: string) => {
    const last = result.at(-1)
    if (last?.kind === 'text') last.source += source
    else if (source) result.push({ kind: 'text', source })
  }
  let cut = 0
  let held: number | undefined
  for (const [index, { start: blockStart, end: blockEnd, tokens }] of blocks.entries()) {
    const block = text.slice(blockStart, blockEnd)
    const found = CHAT_VISUALS.flatMap((visual) => visual.match(place(block, tokens))).sort((a, b) => a.start - b.start)
    // A list may still grow by the next block: its thumbnails wait to follow all of it.
    if (settledOnly && index === blocks.length - 1 && found.some(({ after }) => after) && content(tokens).at(-1)?.type === 'list') {
      held = blockStart
      break
    }
    const after: VisualSegment[] = []
    for (const visual of found) {
      pushText(text.slice(cut, blockStart + visual.start))
      // A thumbnail takes the spaces after it: a wider item indent would un-nest the item's sub-items.
      const end = visual.after ? visual.end + /^[ \t]*/.exec(block.slice(visual.end))![0].length : visual.end
      const segment: VisualSegment = { kind: 'visual', source: block.slice(visual.start, end), draw: visual.draw, ...(visual.after && { after: true }) }
      if (visual.after) after.push(segment)
      else result.push(segment)
      cut = blockStart + end
    }
    if (after.length) {
      pushText(text.slice(cut, blockEnd))
      result.push(...after)
      cut = blockEnd
    }
  }
  const end = held ?? (settledOnly && split.tail ? text.indexOf(split.tail, blocks.at(-1)?.end ?? 0) : text.length)
  pushText(text.slice(cut, end))
  return { segments: result, tail: text.slice(end) }
}
