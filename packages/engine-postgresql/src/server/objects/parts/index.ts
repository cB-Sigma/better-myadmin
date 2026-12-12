import type { Cell, DefinitionParts, DefinitionPartsSpec } from '@bettermyadmin/engine-api'
import { PgEngineError } from '../../errors.ts'
import {
  type ConstraintParts,
  FOREIGN_ACTIONS,
  blankConstraint,
  composeConstraint,
  constraintComplete,
  parseConstraint,
} from './constraint.ts'
import { type IndexColumn, blankIndexColumn, composeIndexColumns, parseIndexColumns } from './indexColumns.ts'
import {
  type RoutineArgument,
  type RoutineParts,
  blankRoutine,
  composeRoutine,
  parseRoutine,
  routineComplete,
} from './routine.ts'

/**
 * Definitions PostgreSQL keeps as text, as the parts of a form: the engine takes the text apart and
 * puts it together, so a page shows fields and writes no statement. A definition the parts cannot
 * carry whole is not taken apart (`takeApart` answers null) and stays text.
 */
const refuse = (message: string): never => {
  throw new PgEngineError('other', message)
}

export type Shape = 'constraint' | 'index-key' | 'routine'

const choices = (...pairs: [string, string][]) => pairs.map(([value, label]) => ({ value, label }))
const DEFERRABLE = choices(
  ['', 'Checked at once'],
  ['deferrable', 'Can be deferred'],
  ['deferred', 'Deferred to the end of the transaction'],
)
const ACTION_LABELS: Record<string, string> = {
  none: 'Refuse (NO ACTION)',
  restrict: 'Refuse at once (RESTRICT)',
  cascade: 'Do the same (CASCADE)',
  null: 'Set to NULL',
  default: 'Set to the default',
}
const ACTIONS = FOREIGN_ACTIONS.map((value) => ({ value, label: ACTION_LABELS[value] as string }))

const SPECS: Record<Shape, DefinitionPartsSpec> = {
  constraint: {
    shape: 'constraint',
    choices: {
      type: choices(
        ['primary', 'Primary key'],
        ['unique', 'Unique'],
        ['foreign', 'Foreign key'],
        ['check', 'Check'],
      ),
      onUpdate: ACTIONS,
      onDelete: ACTIONS,
      deferrable: DEFERRABLE,
    },
    blank: {
      primary: blankConstraint('primary'),
      unique: blankConstraint('unique'),
      foreign: blankConstraint('foreign'),
      check: blankConstraint('check'),
    },
  },
  'index-key': {
    shape: 'index-key',
    choices: {
      nulls: choices(['', 'Default'], ['first', 'First'], ['last', 'Last']),
    },
    blank: { '': { columns: [blankIndexColumn()] } },
  },
  routine: {
    shape: 'routine',
    choices: {
      variety: choices(['function', 'Function'], ['procedure', 'Procedure']),
      mode: choices(['', 'IN'], ['out', 'OUT'], ['inout', 'INOUT'], ['variadic', 'VARIADIC']),
      language: choices(['sql', 'sql'], ['plpgsql', 'plpgsql']),
      volatility: choices(['', 'Volatile'], ['stable', 'Stable'], ['immutable', 'Immutable']),
      parallel: choices(['', 'Unsafe'], ['restricted', 'Restricted'], ['safe', 'Safe']),
    },
    blank: { function: blankRoutine('', 'function'), procedure: blankRoutine('', 'procedure') },
  },
}

/** The fields of a kind that are definitions with parts, and the shape of each. */
const SHAPES: Record<string, Record<string, Shape>> = {
  constraint: { definition: 'constraint' },
  index: { columns: 'index-key' },
  function: { definition: 'routine' },
}

export const shapeOf = (kind: string, property: string): Shape | undefined => SHAPES[kind]?.[property]
export const partsSpec = (shape: Shape): DefinitionPartsSpec => SPECS[shape]
/** The fields of a kind that have parts. */
export const partsFields = (kind: string): string[] => Object.keys(SHAPES[kind] ?? {})

// ── reading parts a page sent ──────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>
const isJson = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const flag = (v: unknown): boolean => v === true || v === 'true'
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(str) : [])
const one = <T extends string>(v: unknown, allowed: readonly T[], what: string): T =>
  allowed.includes(v as T) ? (v as T) : refuse(`"${str(v)}" is no ${what}`)
const DEFER = ['', 'deferrable', 'deferred'] as const

/** A clause of newer servers: kept only where it is set. */
const newer = <K extends string>(j: Json, ...keys: K[]): { [P in K]?: true } =>
  Object.fromEntries(keys.filter((k) => flag(j[k])).map((k) => [k, true])) as { [P in K]?: true }

function constraintOf(j: Json): ConstraintParts {
  const type = one(j.type, ['primary', 'unique', 'check', 'foreign'] as const, 'kind of constraint')
  switch (type) {
    case 'primary':
      return {
        type,
        columns: strs(j.columns),
        include: strs(j.include),
        deferrable: one(j.deferrable ?? '', DEFER, 'time of checking'),
        ...newer(j, 'overlaps'),
      }
    case 'unique':
      return {
        type,
        columns: strs(j.columns),
        include: strs(j.include),
        nullsNotDistinct: flag(j.nullsNotDistinct),
        deferrable: one(j.deferrable ?? '', DEFER, 'time of checking'),
        ...newer(j, 'overlaps'),
      }
    case 'check':
      return {
        type,
        expression: str(j.expression),
        noInherit: flag(j.noInherit),
        notValid: flag(j.notValid),
        ...newer(j, 'notEnforced'),
      }
    case 'foreign':
      return {
        type,
        columns: strs(j.columns),
        refSchema: str(j.refSchema),
        refTable: str(j.refTable),
        refColumns: strs(j.refColumns),
        matchFull: flag(j.matchFull),
        onUpdate: one(j.onUpdate ?? 'none', FOREIGN_ACTIONS, 'action of a foreign key'),
        onDelete: one(j.onDelete ?? 'none', FOREIGN_ACTIONS, 'action of a foreign key'),
        deferrable: one(j.deferrable ?? '', DEFER, 'time of checking'),
        notValid: flag(j.notValid),
        ...newer(j, 'period', 'notEnforced'),
      }
  }
}

const indexColumnsOf = (j: Json): IndexColumn[] =>
  (Array.isArray(j.columns) ? j.columns : []).filter(isJson).map((c) => ({
    expression: str(c.expression),
    ...(str(c.column) !== '' ? { column: str(c.column) } : {}),
    descending: flag(c.descending),
    nulls: one(c.nulls ?? '', ['', 'first', 'last'] as const, 'place of the NULLs'),
  }))

function routineOf(j: Json): RoutineParts {
  return {
    variety: one(j.variety, ['function', 'procedure'] as const, 'kind of routine'),
    name: str(j.name),
    args: (Array.isArray(j.args) ? j.args : []).filter(isJson).map(
      (a): RoutineArgument => ({
        mode: one(a.mode ?? '', ['', 'in', 'out', 'inout', 'variadic'] as const, 'mode of an argument'),
        name: str(a.name),
        type: str(a.type),
        default: str(a.default),
      }),
    ),
    returns: str(j.returns),
    language: str(j.language),
    volatility: one(j.volatility ?? '', ['', 'immutable', 'stable'] as const, 'volatility'),
    parallel: one(j.parallel ?? '', ['', 'safe', 'restricted'] as const, 'parallel safety'),
    leakproof: flag(j.leakproof),
    strict: flag(j.strict),
    securityDefiner: flag(j.securityDefiner),
    cost: str(j.cost),
    other: str(j.other),
    tag: str(j.tag),
    body: str(j.body),
  }
}

// ── the two directions ─────────────────────────────────────────────────────────────────────────

/** The parts of a definition; null when the same definition could not be written back from them. */
export function takeApart(shape: Shape, text: string): DefinitionParts | null {
  switch (shape) {
    case 'constraint':
      return parseConstraint(text)
    case 'index-key': {
      const columns = parseIndexColumns(text)
      return columns === null ? null : { columns }
    }
    case 'routine':
      return parseRoutine(text)
  }
}

/** The definition the parts make. Parts that are not enough for one are refused, saying what is missing. */
export function putTogether(shape: Shape, parts: DefinitionParts, as?: { routineName?: string }): string {
  if (!isJson(parts)) refuse('The parts of a definition are an object')
  switch (shape) {
    case 'constraint': {
      const p = constraintOf(parts)
      if (!constraintComplete(p))
        refuse(
          p.type === 'check'
            ? 'A check needs its condition'
            : p.type === 'foreign'
              ? 'A foreign key needs its columns, the table it points at and as many columns there'
              : 'A key needs at least one column',
        )
      return composeConstraint(p)
    }
    case 'index-key': {
      const text = composeIndexColumns(indexColumnsOf(parts))
      return text === '' ? refuse('An index needs at least one column or expression') : text
    }
    case 'routine': {
      const read = routineOf(parts)
      const p = as?.routineName !== undefined ? { ...read, name: as.routineName } : read
      if (!routineComplete(p))
        refuse(
          'A routine needs a name, a language, a type for each argument and, for a function, what it returns',
        )
      return composeRoutine(p)
    }
  }
}

// ── parts inside the values of a change ────────────────────────────────────────────────────────

/** A cell tree as plain data: a record as an object, a list as an array, text as text. */
function plain(c: Cell): unknown {
  if (c === null || typeof c === 'string') return c
  if ('list' in c) return c.list.map(plain)
  if ('map' in c) return Object.fromEntries(Object.entries(c.map).map(([k, v]) => [k, plain(v)]))
  return null
}

/**
 * The value of a field that has parts, as the text the kind's form takes: a page sends the text
 * itself, or the parts as a record, which are put together here.
 */
export function definitionText(shape: Shape, value: Cell, as?: { routineName?: string }): Cell {
  if (value === null || typeof value === 'string' || !('map' in value)) return value
  return putTogether(shape, plain(value) as DefinitionParts, as)
}
