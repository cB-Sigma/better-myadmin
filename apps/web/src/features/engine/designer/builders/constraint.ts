import { closing, lossless, plainName, splitTop, sqlName } from './sqltext.ts'

/**
 * A table constraint as parts a form can offer, read from and written to the text PostgreSQL prints
 * for it (what follows ADD CONSTRAINT name). Kinds the form has no parts for (EXCLUDE, NOT NULL) and
 * clauses it does not know stay text.
 */
export type ForeignAction = 'NO ACTION' | 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT'
export const FOREIGN_ACTIONS: readonly ForeignAction[] = [
  'NO ACTION',
  'RESTRICT',
  'CASCADE',
  'SET NULL',
  'SET DEFAULT',
]
export type Deferrable = '' | 'DEFERRABLE' | 'DEFERRABLE INITIALLY DEFERRED'

export type ConstraintParts =
  | { type: 'primary'; columns: string[]; include: string[] }
  | { type: 'unique'; columns: string[]; include: string[]; nullsNotDistinct: boolean }
  | { type: 'check'; expression: string; noInherit: boolean; notValid: boolean }
  | {
      type: 'foreign'
      columns: string[]
      /** The referenced table as SQL names it (schema.table). */
      table: string
      refColumns: string[]
      matchFull: boolean
      onUpdate: ForeignAction
      onDelete: ForeignAction
      deferrable: Deferrable
      notValid: boolean
    }

export const blankConstraint = (type: ConstraintParts['type']): ConstraintParts => {
  switch (type) {
    case 'primary':
      return { type, columns: [], include: [] }
    case 'unique':
      return { type, columns: [], include: [], nullsNotDistinct: false }
    case 'check':
      return { type, expression: '', noInherit: false, notValid: false }
    case 'foreign':
      return {
        type,
        columns: [],
        table: '',
        refColumns: [],
        matchFull: false,
        onUpdate: 'NO ACTION',
        onDelete: 'NO ACTION',
        deferrable: '',
        notValid: false,
      }
  }
}

const names = (columns: readonly string[]) => columns.map(sqlName).join(', ')

export function composeConstraint(p: ConstraintParts): string {
  switch (p.type) {
    case 'primary':
      return `PRIMARY KEY (${names(p.columns)})${p.include.length > 0 ? ` INCLUDE (${names(p.include)})` : ''}`
    case 'unique':
      return `UNIQUE${p.nullsNotDistinct ? ' NULLS NOT DISTINCT' : ''} (${names(p.columns)})${
        p.include.length > 0 ? ` INCLUDE (${names(p.include)})` : ''
      }`
    case 'check':
      return `CHECK (${p.expression})${p.noInherit ? ' NO INHERIT' : ''}${p.notValid ? ' NOT VALID' : ''}`
    case 'foreign':
      return (
        `FOREIGN KEY (${names(p.columns)}) REFERENCES ${p.table}(${names(p.refColumns)})` +
        `${p.matchFull ? ' MATCH FULL' : ''}` +
        `${p.onUpdate !== 'NO ACTION' ? ` ON UPDATE ${p.onUpdate}` : ''}` +
        `${p.onDelete !== 'NO ACTION' ? ` ON DELETE ${p.onDelete}` : ''}` +
        `${p.deferrable !== '' ? ` ${p.deferrable}` : ''}${p.notValid ? ' NOT VALID' : ''}`
      )
  }
}

/** The bracketed list at the start of `text` and what follows it; null when there is none. */
function list(text: string): { items: string[]; rest: string } | null {
  const t = text.trimStart()
  if (!t.startsWith('(')) return null
  const end = closing(t, 0)
  if (end < 0) return null
  return { items: splitTop(t.slice(1, end - 1)), rest: t.slice(end) }
}

const take = (rest: string, re: RegExp): { hit: RegExpExecArray | null; rest: string } => {
  const hit = re.exec(rest)
  return { hit, rest: hit === null ? rest : rest.slice(hit[0].length) }
}

function read(def: string): ConstraintParts | null {
  const text = def.trim().replace(/;$/, '')
  if (/^PRIMARY KEY\b/.test(text)) {
    const cols = list(text.slice('PRIMARY KEY'.length))
    if (cols === null) return null
    const inc = take(cols.rest, /^\s*INCLUDE\b/)
    const include = inc.hit === null ? { items: [], rest: cols.rest } : list(inc.rest)
    if (include === null) return null
    return { type: 'primary', columns: cols.items.map(plainName), include: include.items.map(plainName) }
  }
  if (/^UNIQUE\b/.test(text)) {
    const nnd = take(text.slice('UNIQUE'.length), /^\s*NULLS NOT DISTINCT\b/)
    const cols = list(nnd.rest)
    if (cols === null) return null
    const inc = take(cols.rest, /^\s*INCLUDE\b/)
    const include = inc.hit === null ? { items: [], rest: cols.rest } : list(inc.rest)
    if (include === null) return null
    return {
      type: 'unique',
      columns: cols.items.map(plainName),
      include: include.items.map(plainName),
      nullsNotDistinct: nnd.hit !== null,
    }
  }
  if (/^CHECK\b/.test(text)) {
    const t = text.slice('CHECK'.length).trimStart()
    if (!t.startsWith('(')) return null
    const end = closing(t, 0)
    if (end < 0) return null
    const noInherit = take(t.slice(end), /^\s*NO INHERIT\b/)
    const notValid = take(noInherit.rest, /^\s*NOT VALID\b/)
    return {
      type: 'check',
      expression: t.slice(1, end - 1),
      noInherit: noInherit.hit !== null,
      notValid: notValid.hit !== null,
    }
  }
  if (/^FOREIGN KEY\b/.test(text)) {
    const cols = list(text.slice('FOREIGN KEY'.length))
    if (cols === null) return null
    const ref = take(cols.rest, /^\s*REFERENCES\s+/)
    if (ref.hit === null) return null
    const open = ref.rest.indexOf('(')
    if (open < 0) return null
    const table = ref.rest.slice(0, open).trim()
    const refCols = list(ref.rest.slice(open))
    if (refCols === null || table === '') return null
    const match = take(refCols.rest, /^\s*MATCH (FULL|SIMPLE)\b/)
    const action = '(NO ACTION|RESTRICT|CASCADE|SET NULL|SET DEFAULT)\\b'
    const upd = take(match.rest, new RegExp(`^\\s*ON UPDATE ${action}`))
    const del = take(upd.rest, new RegExp(`^\\s*ON DELETE ${action}`))
    const defer = take(del.rest, /^\s*(DEFERRABLE INITIALLY DEFERRED|DEFERRABLE)\b/)
    const notValid = take(defer.rest, /^\s*NOT VALID\b/)
    return {
      type: 'foreign',
      columns: cols.items.map(plainName),
      table,
      refColumns: refCols.items.map(plainName),
      matchFull: match.hit?.[1] === 'FULL',
      onUpdate: (upd.hit?.[1] as ForeignAction | undefined) ?? 'NO ACTION',
      onDelete: (del.hit?.[1] as ForeignAction | undefined) ?? 'NO ACTION',
      deferrable: (defer.hit?.[1] as Deferrable | undefined) ?? '',
      notValid: notValid.hit !== null,
    }
  }
  return null
}

/** The parts of a definition, or null when the form could not write the same definition back. */
export function parseConstraint(def: string): ConstraintParts | null {
  const parts = read(def)
  return parts !== null && lossless(def, composeConstraint(parts)) ? parts : null
}

/** True when the parts are enough to write a definition the server can take. */
export function constraintComplete(p: ConstraintParts): boolean {
  switch (p.type) {
    case 'primary':
    case 'unique':
      return p.columns.length > 0
    case 'check':
      return p.expression.trim() !== ''
    case 'foreign':
      return p.columns.length > 0 && p.table.trim() !== '' && p.refColumns.length === p.columns.length
  }
}
