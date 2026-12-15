import type { Element, ElementContent, Root } from 'hast'
import { SKIP, visit } from 'unist-util-visit'

const isBlank = (node: ElementContent) => (node.type === 'text' && !node.value.trim()) || (node.type === 'element' && node.tagName === 'br')
const firstContent = (children: ElementContent[]) => children.find((child) => !isBlank(child))
/** The pictures a run of children opens with, blanks between them skipped. */
const leadingImages = (children: ElementContent[]) => {
  const images: Element[] = []
  for (const child of children) {
    if (isImage(child)) images.push(child)
    else if (!isBlank(child)) break
  }
  return images
}
const isImage = (node: ElementContent | undefined): node is Element => node?.type === 'element' && node.tagName === 'img'

/** Marks each picture after words on its line as inline: an icon in its sentence, drawn as main draws an image. */
function markInline(paragraph: Element) {
  let wordsOnLine = false
  for (const child of paragraph.children) {
    if (child.type === 'element' && child.tagName === 'br') wordsOnLine = false
    else if (isImage(child)) {
      if (wordsOnLine) child.properties.dataLayout = 'inline'
    } else if (child.type === 'text') wordsOnLine = child.value.includes('\n') ? !!child.value.slice(child.value.lastIndexOf('\n')).trim() : wordsOnLine || !!child.value.trim()
    else wordsOnLine = true
  }
}

/** One paragraph per picture, each keeping the lines after it (its credit), for a paragraph that opens with a picture. */
function pictureParagraphs(paragraph: Element): Element[] {
  const pictures: Element[] = []
  for (const child of paragraph.children) {
    if (isImage(child) && child.properties.dataLayout !== 'inline') pictures.push({ type: 'element', tagName: 'p', properties: { dataPicture: '' }, children: [] })
    pictures.at(-1)?.children.push(child)
  }
  for (const picture of pictures) {
    while (picture.children.length && isBlank(picture.children[picture.children.length - 1])) picture.children.pop()
  }
  return pictures
}

/**
 * Marks the layout of a reply's pictures from how the agent ordered them: each picture that opens a
 * paragraph gets a paragraph of its own (CSS sets back-to-back ones side by side), and the pictures
 * opening an item of a top-level list are that item's thumbnails, as chat apps send it (chat-visuals.ts).
 */
export function rehypePictureLayout() {
  return (tree: Root) => {
    visit(tree, 'element', (node, index, parent) => {
      if (node.tagName === 'p') markInline(node)
      if ((node.tagName === 'ul' || node.tagName === 'ol') && parent?.type === 'root') {
        for (const item of node.children) {
          if (item.type !== 'element' || item.tagName !== 'li') continue
          const first = firstContent(item.children)
          const opening = first?.type === 'element' && first.tagName === 'p' ? first : undefined
          const pictures = leadingImages(opening ? opening.children : item.children)
          if (!pictures.length) continue
          for (const picture of pictures) picture.properties.dataLayout = 'thumb'
          // The rest of the item goes in a block beside the floated thumbnails, so text taller than them stays beside them.
          const after = (children: ElementContent[]) => children.slice(children.indexOf(pictures[pictures.length - 1]) + 1)
          const rest = opening ? [{ ...opening, children: after(opening.children) }, ...item.children.slice(item.children.indexOf(opening) + 1)] : after(item.children)
          item.children = [...pictures, { type: 'element', tagName: 'div', properties: { className: ['flow-root'] }, children: rest }]
          // The item holds its floated thumbnail. In a bulleted list the thumbnail takes the bullet's place,
          // back over prose-sm's list indent so it lines up with the text above.
          item.properties.className = ['after:table', 'after:clear-both', ...(node.tagName === 'ul' ? ['list-none', '-ml-[1.5714286em]', 'pl-0'] : [])]
        }
      } else if (node.tagName === 'p' && parent && index !== undefined && !(parent.type === 'element' && parent.tagName === 'li') && leadingImages(node.children).length) {
        const pictures = pictureParagraphs(node)
        parent.children.splice(index, 1, ...pictures)
        return [SKIP, index + pictures.length]
      }
    })
  }
}
