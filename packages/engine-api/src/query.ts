import type { Cell, CellMap } from './cell.ts'
import type { EngineError } from './errors.ts'
import type { FieldPath } from './filter.ts'
import type { ObjectRef } from './ref.ts'

/** A statement in one of the engine's query languages (docs/architecture/18-multi-engine.md#queries-and-results). */
export interface NativeQuery {
  /** A `QueryLanguage` id of the engine. */
  language: string
  text: string
  /**
   * Positional parameters: text the server reads as the type it expects, null, or a binary cell for
   * bytes. A cell the engine cannot bind (a list, a map, a tag it does not know) is refused with an
   * error of kind 'invalid-value'.
   */
  params?: readonly Cell[]
  /** What a planned statement costs, where the engine plans its changes. */
  step?: PlannedStep
}

/** A statement of a planned change, apart from the comment that says the same in `text`. */
export interface PlannedStep {
  /** The safety classes, gravest or not, as the engine names them. */
  classes: string[]
  note: string
  /** What the person should know before any of the plan runs; on its first statement. */
  warnings: string[]
  /** The statement alone. */
  statement: string
}

/** How the app treats a value: its editor, alignment and formatting. `opaque` always works and edits as text. */
export const REPRESENTATIONS = [
  'integer',
  'decimal',
  'float',
  'boolean',
  'text',
  'bytes',
  'date',
  'time',
  'timestamp',
  'interval',
  'json',
  'array',
  'record',
  'enum',
  'geometry',
  'opaque',
] as const
export type Representation = (typeof REPRESENTATIONS)[number]

export interface ColumnMeta {
  name: string
  /** The type as the engine prints it: 'int unsigned', 'numeric(10,2)', 'timestamptz'. */
  nativeType: string
  rep: Representation
  nullable: boolean | null
  /**
   * Where the value comes from, when the engine knows: decides whether the result is editable.
   * `field` is the top-level field; `path` the whole path when the value comes from inside it
   * (['address', 'city']), absent for a top-level field. null whenever the engine cannot tell: a
   * computed column, a document without a declared shape, and every column of a native result on
   * an engine whose protocol does not carry the origin of a column (TDS without browse mode).
   */
  source: { container: ObjectRef; field: string; path?: FieldPath } | null
  /** The object of the column's type (of its elements, for an array), when it is one the user defined. */
  typeRef?: ObjectRef | null
  /**
   * The values of this type are not written by typing them (a raster, a topology element): the
   * grid offers no editor for them, and this says why.
   */
  readOnly?: string
  /**
   * What the column's field takes beside values of its own type, where the engine does not bind a
   * field to its type (`ValueKinds`). Absent: the type's kind only.
   */
  valueKinds?: ValueKinds
  /** Engine-private metadata, read only by that engine's own code. */
  native?: unknown
}

/**
 * The kinds of value a field takes beside its type's own, for an engine whose fields hold values
 * of more kinds than their type says (`TypeInfo.valueTags`; a SQLite column outside a STRICT
 * table). A form offers them as a choice of how a typed value is stored; a field without it takes
 * what its type says and nothing else.
 */
export interface ValueKinds {
  /** The tags of the `TaggedCell`s the field takes, in the order a form lists them. */
  readonly tags: readonly string[]
  /**
   * The field also takes bytes (a `BinaryCell`) whatever its type: the engine's word for such a
   * value ('blob'). Absent: bytes only where the type is binary.
   */
  readonly bytes?: string
}

/** What a session yields while it executes a query, in order. */
export type ResultItem =
  /** Starts a tabular result. */
  | { kind: 'columns'; columns: ColumnMeta[] }
  /** A batch of rows of the current tabular result; may repeat. */
  | { kind: 'rows'; rows: Cell[][] }
  /** Records without fixed columns; may repeat. */
  | { kind: 'documents'; documents: CellMap[] }
  /** Ends one result (or one statement that returned none). */
  | { kind: 'done'; affected: number | null; insertId: string | null; message: string | null; ms: number }
  /**
   * Something the server said beside its results, where in the stream it said it. `error` is a
   * failure message of a unit that may go on after it (a T-SQL batch; capability `query.messages`):
   * it is reported in its place, and the unit's first error is still the `error` item that ends the
   * stream. `line` is the line within the unit that ran (1-based), as `EngineError.line`. `label`
   * is the heading the engine's own tools print over the message (`Msg 208, Level 16, State 1,
   * Line 3`), for a console to show as it is.
   */
  | {
      kind: 'notice'
      level: 'info' | 'warning' | 'error'
      message: string
      code?: string
      line?: number
      label?: string
    }
  /** `line`: where the failing statement starts in the input, when the input is a script read as a stream (1-based). */
  | { kind: 'error'; error: EngineError; line?: number }
