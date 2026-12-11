import { lossless, splitTop } from './sqltext.ts'

/**
 * The key of an index as rows a form can offer: what each part indexes (a column, or an expression
 * with its collation and operator class, kept as written), its order, and where its NULLs sort.
 */
export interface IndexColumn {
  /** A column name or an expression, with any COLLATE and operator class, as SQL. */
  expression: string
  descending: boolean
  nulls: '' | 'FIRST' | 'LAST'
}

export const blankIndexColumn = (): IndexColumn => ({ expression: '', descending: false, nulls: '' })

export const composeIndexColumns = (columns: readonly IndexColumn[]): string =>
  columns
    .filter((c) => c.expression.trim() !== '')
    .map(
      (c) =>
        `${c.expression.trim()}${c.descending ? ' DESC' : ''}${c.nulls !== '' ? ` NULLS ${c.nulls}` : ''}`,
    )
    .join(', ')

function read(text: string): IndexColumn[] {
  return splitTop(text).map((part) => {
    const nulls = / NULLS (FIRST|LAST)$/.exec(part)
    const head = nulls === null ? part : part.slice(0, nulls.index)
    const desc = / DESC$/.test(head)
    return {
      expression: desc ? head.slice(0, -' DESC'.length) : head,
      descending: desc,
      nulls: (nulls?.[1] as 'FIRST' | 'LAST' | undefined) ?? '',
    }
  })
}

/** The rows of a key, or null when the form could not write the same key back. */
export function parseIndexColumns(text: string): IndexColumn[] | null {
  if (text.trim() === '') return []
  const rows = read(text)
  return lossless(text, composeIndexColumns(rows)) ? rows : null
}
