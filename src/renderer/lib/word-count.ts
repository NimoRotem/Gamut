const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' })

/** Words as the language splits them: Chinese and Japanese write none of the spaces between theirs. */
export function wordCount(text: string): number {
  let count = 0
  for (const segment of WORDS.segment(text)) if (segment.isWordLike) count++
  return count
}
