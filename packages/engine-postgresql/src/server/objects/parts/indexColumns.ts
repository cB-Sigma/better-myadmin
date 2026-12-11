import { lossless, splitTop, sqlName } from './sqltext.ts'

/**
 * The key of an index as rows a form can offer: what each part indexes (a column, or an expression
 * with its collation and operator class, kept as written), its order, and where its NULLs sort.
 */
export interface IndexColumn {
  /** A column name or an expression, with any COLLATE and operator class, as SQL. */
  expression: string
  /**
   * A column by its plain name, in place of an expression: what a form sends for a row that names
   * a column of the table, so the name is quoted here. A key that is read has expressions only.
   */
  column?: string
  descending: boolean
  nulls: '' | 'first' | 'last'
}

export const blankIndexColumn = (): IndexColumn => ({ expression: '', descending: false, nulls: '' })

export const composeIndexColumns = (columns: readonly IndexColumn[]): string =>
  columns
    .map((c) => ({ ...c, expression: c.column !== undefined ? sqlName(c.column) : c.expression.trim() }))
    .filter((c) => c.expression !== '')
    .map(
      (c) =>
        `${c.expression}${c.descending ? ' DESC' : ''}${c.nulls !== '' ? ` NULLS ${c.nulls.toUpperCase()}` : ''}`,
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
      nulls: (nulls?.[1]?.toLowerCase() as 'first' | 'last' | undefined) ?? '',
    }
  })
}

/** The rows of a key, or null when the form could not write the same key back. */
export function parseIndexColumns(text: string): IndexColumn[] | null {
  if (text.trim() === '') return []
  const rows = read(text)
  return lossless(text, composeIndexColumns(rows)) ? rows : null
}
