/** Word counting and string formatting utilities for IM message limits and templates. */
const words = new Intl.Segmenter('zh', { granularity: 'word' })
export const IM_WORDS = 100
export const NOTE_WORDS = 30
/** Counts word-like segments across Chinese, English, and mixed text, ignoring punctuation. */
export function wordCount(text: string): number {
  let count = 0
  for (const segment of words.segment(text)) if (segment.isWordLike) count++
  return count
}
/** Validates that an outgoing IM Markdown message does not exceed `IM_WORDS` (link labels and URLs both count toward the limit). */
export function checkedImText(text: string): string {
  const count = wordCount(text)
  if (count > IM_WORDS) throw new Error(`IM message has ${count} words; maximum is ${IM_WORDS}. Rewrite as a short high-level update. Do not split it into multiple messages.`)
  return text
}
export const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '')
/** Case-insensitive comparison for GitHub logins and repository names. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** How long a reply in a conversation may be: a person reads it on a phone, and the evidence belongs in the pull request. */
export const REPLY_MAX = 200

/** The first sentence of a report summary, short enough to send; the record keeps every word. */
export function deliverable(summary: string, max = REPLY_MAX): string {
  const one = summary.replace(/\s+/g, ' ').trim()
  // A full stop, question or exclamation mark ends an English sentence only with a space after it, so "v1.2" and
  // "README.md" stay whole.
  // Chinese and Japanese sentences need no space after their mark, so those marks end a sentence on their own.
  const sentence = one.split(/(?<=[.!?])\s|(?<=[\u3002\uff01\uff1f])/)[0] ?? ''
  const text = (sentence || one).replace(/[\s.!?\u3002\uff01\uff1f]+$/, '')
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text || 'The work is done.'
}
