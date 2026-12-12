import { closing, lossless, plainName, splitTop, sqlName } from './sqltext.ts'

/**
 * A table constraint as parts a form can offer, read from and written to the text PostgreSQL prints
 * for it (what follows ADD CONSTRAINT name). Kinds the form has no parts for (EXCLUDE, NOT NULL) and
 * clauses it does not know stay text. The values of the parts are the engine's own words, not the
 * keywords: the keywords are written here.
 */
export type ForeignAction = 'none' | 'restrict' | 'cascade' | 'null' | 'default'
const ACTION_WORDS: Record<ForeignAction, string> = {
  none: 'NO ACTION',
  restrict: 'RESTRICT',
  cascade: 'CASCADE',
  null: 'SET NULL',
  default: 'SET DEFAULT',
}
export const FOREIGN_ACTIONS = Object.keys(ACTION_WORDS) as ForeignAction[]
const actionOf = (words: string | undefined): ForeignAction =>
  FOREIGN_ACTIONS.find((a) => ACTION_WORDS[a] === words) ?? 'none'
export type Deferrable = '' | 'deferrable' | 'deferred'
const DEFER_WORDS: Record<Deferrable, string> = {
  '': '',
  deferrable: 'DEFERRABLE',
  deferred: 'DEFERRABLE INITIALLY DEFERRED',
}
const deferOf = (words: string | undefined): Deferrable =>
  words === 'DEFERRABLE' ? 'deferrable' : words === 'DEFERRABLE INITIALLY DEFERRED' ? 'deferred' : ''

/**
 * Clauses of newer servers a definition may carry: present (and true) only in parts read from a
 * definition that has them, so a form offers them only where the server wrote them.
 */
interface Newer {
  /** The last column of a key is a range that must not overlap (WITHOUT OVERLAPS). */
  overlaps?: true
  /** The last column on both sides of a foreign key is a period (PERIOD). */
  period?: true
  /** The constraint is recorded, not checked (NOT ENFORCED). */
  notEnforced?: true
}

export type ConstraintParts =
  | ({ type: 'primary'; columns: string[]; include: string[]; deferrable: Deferrable } & Pick<
      Newer,
      'overlaps'
    >)
  | ({
      type: 'unique'
      columns: string[]
      include: string[]
      nullsNotDistinct: boolean
      deferrable: Deferrable
    } & Pick<Newer, 'overlaps'>)
  | ({ type: 'check'; expression: string; noInherit: boolean; notValid: boolean } & Pick<
      Newer,
      'notEnforced'
    >)
  | ({
      type: 'foreign'
      columns: string[]
      /** The schema of the referenced table; empty where the definition names the table alone. */
      refSchema: string
      refTable: string
      refColumns: string[]
      matchFull: boolean
      onUpdate: ForeignAction
      onDelete: ForeignAction
      deferrable: Deferrable
      notValid: boolean
    } & Pick<Newer, 'period' | 'notEnforced'>)

export const blankConstraint = (type: ConstraintParts['type']): ConstraintParts => {
  switch (type) {
    case 'primary':
      return { type, columns: [], include: [], deferrable: '' }
    case 'unique':
      return { type, columns: [], include: [], nullsNotDistinct: false, deferrable: '' }
    case 'check':
      return { type, expression: '', noInherit: false, notValid: false }
    case 'foreign':
      return {
        type,
        columns: [],
        refSchema: '',
        refTable: '',
        refColumns: [],
        matchFull: false,
        onUpdate: 'none',
        onDelete: 'none',
        deferrable: '',
        notValid: false,
      }
  }
}

const names = (columns: readonly string[], last = '', lastBefore = '') =>
  columns
    .map((c, i) => (i === columns.length - 1 ? `${lastBefore}${sqlName(c)}${last}` : sqlName(c)))
    .join(', ')
const key = (p: { columns: string[]; overlaps?: true }) =>
  names(p.columns, p.overlaps ? ' WITHOUT OVERLAPS' : '')
const OVERLAPS = /\s+WITHOUT OVERLAPS$/
const PERIOD = /^PERIOD\s+/
/** What follows the clauses every constraint has: whether it is checked at all, or only for new rows. */
const standing = (p: { notValid: boolean; notEnforced?: true }) =>
  p.notEnforced ? ' NOT ENFORCED' : p.notValid ? ' NOT VALID' : ''
function readStanding(rest: string): { notValid: boolean; notEnforced?: true } {
  const off = take(rest, /^\s*NOT ENFORCED\b/)
  if (off.hit !== null) return { notValid: false, notEnforced: true }
  return { notValid: take(rest, /^\s*NOT VALID\b/).hit !== null }
}
/** The columns of a key, and whether the last one must not overlap. */
function keyColumns(items: string[]): { columns: string[]; overlaps?: true } {
  const last = items[items.length - 1]
  if (last === undefined || !OVERLAPS.test(last)) return { columns: items.map(plainName) }
  return { columns: [...items.slice(0, -1), last.replace(OVERLAPS, '')].map(plainName), overlaps: true }
}
const defer = (d: Deferrable) => (d !== '' ? ` ${DEFER_WORDS[d]}` : '')
const DEFER = /^\s*(DEFERRABLE INITIALLY DEFERRED|DEFERRABLE)\b/

export function composeConstraint(p: ConstraintParts): string {
  switch (p.type) {
    case 'primary':
      return `PRIMARY KEY (${key(p)})${p.include.length > 0 ? ` INCLUDE (${names(p.include)})` : ''}${defer(p.deferrable)}`
    case 'unique':
      return `UNIQUE${p.nullsNotDistinct ? ' NULLS NOT DISTINCT' : ''} (${key(p)})${
        p.include.length > 0 ? ` INCLUDE (${names(p.include)})` : ''
      }${defer(p.deferrable)}`
    case 'check':
      return `CHECK (${p.expression})${p.noInherit ? ' NO INHERIT' : ''}${standing(p)}`
    case 'foreign':
      return (
        `FOREIGN KEY (${names(p.columns, '', p.period ? 'PERIOD ' : '')}) REFERENCES ${p.refSchema !== '' ? `${sqlName(p.refSchema)}.` : ''}${sqlName(p.refTable)}(${names(p.refColumns, '', p.period ? 'PERIOD ' : '')})` +
        `${p.matchFull ? ' MATCH FULL' : ''}` +
        `${p.onUpdate !== 'none' ? ` ON UPDATE ${ACTION_WORDS[p.onUpdate]}` : ''}` +
        `${p.onDelete !== 'none' ? ` ON DELETE ${ACTION_WORDS[p.onDelete]}` : ''}` +
        `${defer(p.deferrable)}${standing(p)}`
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
    return {
      type: 'primary',
      ...keyColumns(cols.items),
      include: include.items.map(plainName),
      deferrable: deferOf(take(include.rest, DEFER).hit?.[1]),
    }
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
      ...keyColumns(cols.items),
      include: include.items.map(plainName),
      nullsNotDistinct: nnd.hit !== null,
      deferrable: deferOf(take(include.rest, DEFER).hit?.[1]),
    }
  }
  if (/^CHECK\b/.test(text)) {
    const t = text.slice('CHECK'.length).trimStart()
    if (!t.startsWith('(')) return null
    const end = closing(t, 0)
    if (end < 0) return null
    const noInherit = take(t.slice(end), /^\s*NO INHERIT\b/)
    return {
      type: 'check',
      expression: t.slice(1, end - 1),
      noInherit: noInherit.hit !== null,
      ...readStanding(noInherit.rest),
    }
  }
  if (/^FOREIGN KEY\b/.test(text)) {
    const cols = list(text.slice('FOREIGN KEY'.length))
    if (cols === null) return null
    const ref = take(cols.rest, /^\s*REFERENCES\s+/)
    if (ref.hit === null) return null
    const open = ref.rest.indexOf('(')
    if (open < 0) return null
    // the table as written: a name, or schema.name; a dot inside quotes is part of a name
    const written = /^((?:"(?:[^"]|"")*"|[^".(\s]+)\.)?("(?:[^"]|"")*"|[^".(\s]+)\s*$/.exec(
      ref.rest.slice(0, open),
    )
    const refCols = list(ref.rest.slice(open))
    if (refCols === null || written === null) return null
    const match = take(refCols.rest, /^\s*MATCH (FULL|SIMPLE)\b/)
    const action = '(NO ACTION|RESTRICT|CASCADE|SET NULL|SET DEFAULT)\\b'
    const upd = take(match.rest, new RegExp(`^\\s*ON UPDATE ${action}`))
    const del = take(upd.rest, new RegExp(`^\\s*ON DELETE ${action}`))
    const deferred = take(del.rest, DEFER)
    const period =
      PERIOD.test(cols.items[cols.items.length - 1] ?? '') &&
      PERIOD.test(refCols.items[refCols.items.length - 1] ?? '')
    const plain = (items: string[]) =>
      (period ? [...items.slice(0, -1), (items[items.length - 1] as string).replace(PERIOD, '')] : items).map(
        plainName,
      )
    return {
      type: 'foreign',
      columns: plain(cols.items),
      refSchema: written[1] === undefined ? '' : plainName(written[1].slice(0, -1)),
      refTable: plainName(written[2] as string),
      refColumns: plain(refCols.items),
      matchFull: match.hit?.[1] === 'FULL',
      onUpdate: actionOf(upd.hit?.[1]),
      onDelete: actionOf(del.hit?.[1]),
      deferrable: deferOf(deferred.hit?.[1]),
      ...readStanding(deferred.rest),
      ...(period ? { period: true as const } : {}),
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
      return p.columns.length > 0 && p.refTable.trim() !== '' && p.refColumns.length === p.columns.length
  }
}
