import { KEYWORD_TABLE } from './keywords.ts'

/** PostgreSQL's four keyword classes (the "SQL Key Words" appendix of its documentation). */
export type KeywordCategory =
  /** usable as any name */
  | 'unreserved'
  /** usable as a column or table name, not as a function or type name */
  | 'colName'
  /** usable as a function or type name, not as a column or table name */
  | 'typeFuncName'
  | 'reserved'

const CATEGORY: Record<string, KeywordCategory> = {
  u: 'unreserved',
  c: 'colName',
  t: 'typeFuncName',
  r: 'reserved',
}

const categories = new Map<string, KeywordCategory>()
const needsAs = new Set<string>()
for (const pair of KEYWORD_TABLE.trim().split(/\s+/)) {
  const [name, letter] = pair.split(':') as [string, string]
  categories.set(name, CATEGORY[letter.toLowerCase()]!)
  if (letter === letter.toLowerCase()) needsAs.add(name)
}

/** Lower case as the server folds keywords: ASCII letters only. */
const foldAscii = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())

/** The keyword class of `word` (case-insensitive), or undefined when it is not a keyword. */
export function keywordCategory(word: string): KeywordCategory | undefined {
  // keywords are short ASCII words; skip the lookup for anything else
  if (word.length > 32) return undefined
  return categories.get(foldAscii(word))
}

/** Whether the keyword cannot follow an expression as its column label without AS. */
export function keywordNeedsAs(word: string): boolean {
  return needsAs.has(foldAscii(word))
}

/** Every keyword, in the order of PostgreSQL's list. */
export function keywords(): Array<{ word: string; category: KeywordCategory; bareLabel: boolean }> {
  return [...categories].map(([word, category]) => ({ word, category, bareLabel: !needsAs.has(word) }))
}
