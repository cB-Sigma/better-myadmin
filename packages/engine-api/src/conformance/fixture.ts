import type { Cell } from '../cell.ts'
import type { Engine } from '../engine.ts'
import type { Credentials, OpenRequest, Scope } from '../ports.ts'
import type { ObjectRef } from '../ref.ts'

/**
 * The fixture of the conformance suite (docs/architecture/18-multi-engine.md#testing): one neutral
 * definition of containers, fields, records and references, which each engine's loader turns into
 * its own definitions. Nothing here names an engine or a query language.
 */

export interface FixtureField {
  name: string
  /** What the loader declares: a whole number, or text that holds any Unicode text. */
  rep: 'integer' | 'text'
  nullable: boolean
  /** A text field that must hold values of several hundred characters. */
  long?: boolean
}

export interface FixtureReference {
  /** The referencing fields; more than one for a reference to a key of several fields. */
  fields: readonly string[]
  container: string
  /** The fields of the target's key each of `fields` pairs with, in the same order. */
  targetFields: readonly string[]
}

export interface FixtureContainer {
  name: string
  fields: readonly FixtureField[]
  /** The fields of the primary key; null: the container is declared without any key. */
  key: readonly string[] | null
  /** One value per field, as text. */
  records: readonly (readonly (string | null)[])[]
  references?: readonly FixtureReference[]
}

export interface FixtureDefinition {
  containers: readonly FixtureContainer[]
}

/** Names with every character a statement written by string concatenation would trip over. */
export const HOSTILE_CONTAINER = 'we"ird `na\'me %_ ünï'
export const HOSTILE_FIELD = 'co"l `um\'n\\x %'
export const HOSTILE_VALUE = 'va\'l"ue \\ `x` %_ ☃ 𝄞 -- ; /*'
/** A value longer than any grid cell shows. */
export const LONG_NOTE = Array.from({ length: 60 }, (_v, i) => `lorem ${String(i).padStart(3, '0')}`).join(
  ' ',
)

const pad2 = (n: number) => String(n).padStart(2, '0')

/** A value with characters outside the Basic Multilingual Plane where a cut by UTF-16 code units would split one. */
export const ASTRAL_VALUE = `x𝄞y☃ 𝄞𝄞 ${'tail '.repeat(40)}`
/**
 * Values a comparison by a case-insensitive or space-padding collation calls equal and that are
 * not the same text: a keyless edit of one must leave the others alone.
 */
export const NEAR_TWINS = ['a', 'A', 'a '] as const

/** The number of records of `items`. */
export const ITEM_COUNT = 30

export const CONFORMANCE_FIXTURE: FixtureDefinition = {
  containers: [
    {
      name: 'items',
      fields: [
        { name: 'id', rep: 'integer', nullable: false },
        { name: 'name', rep: 'text', nullable: true },
        { name: 'qty', rep: 'integer', nullable: true },
        { name: 'note', rep: 'text', nullable: true, long: true },
      ],
      key: ['id'],
      records: Array.from({ length: ITEM_COUNT }, (_v, n) => {
        const i = n + 1
        return [
          String(i),
          i === 7 ? null : `item-${pad2(i)}`,
          i === 9 ? null : String(i * 10),
          i === 1 ? LONG_NOTE : `note ${i}`,
        ]
      }),
    },
    {
      name: 'tags',
      fields: [
        { name: 'label', rep: 'text', nullable: true },
        { name: 'weight', rep: 'integer', nullable: true },
      ],
      key: null,
      records: [
        ['red', '1'],
        ['green', '2'],
        ['blue', '3'],
        ['twin', '7'],
        ['twin', '7'],
        [null, '9'],
        ['pale', null],
      ],
    },
    {
      name: 'parts',
      fields: [
        { name: 'id', rep: 'integer', nullable: false },
        { name: 'item_id', rep: 'integer', nullable: true },
        { name: 'label', rep: 'text', nullable: true },
      ],
      key: ['id'],
      records: [
        ['1', '1', 'a'],
        ['2', '1', 'b'],
        ['3', '2', 'c'],
      ],
      references: [{ fields: ['item_id'], container: 'items', targetFields: ['id'] }],
    },
    {
      // a key of two fields of different types
      name: 'pairs',
      fields: [
        { name: 'region', rep: 'text', nullable: false },
        { name: 'no', rep: 'integer', nullable: false },
        { name: 'title', rep: 'text', nullable: true },
      ],
      key: ['region', 'no'],
      records: [
        ['north', '1', 'first of north'],
        ['north', '2', 'second of north'],
        ['south', '1', 'first of south'],
        ['50%_off', '7', 'Sale'],
      ],
    },
    {
      // references the two-field key, its own fields declared in the other order
      name: 'pair_notes',
      fields: [
        { name: 'id', rep: 'integer', nullable: false },
        { name: 'pair_no', rep: 'integer', nullable: true },
        { name: 'pair_region', rep: 'text', nullable: true },
        { name: 'note', rep: 'text', nullable: true },
      ],
      key: ['id'],
      records: [
        ['1', '2', 'north', 'about the second of north'],
        ['2', '1', 'south', 'about the first of south'],
        ['3', null, null, 'about nothing'],
      ],
      references: [
        { fields: ['pair_region', 'pair_no'], container: 'pairs', targetFields: ['region', 'no'] },
      ],
    },
    {
      // keyless, and its records differ only by case and by a trailing space
      name: 'echoes',
      fields: [
        { name: 'word', rep: 'text', nullable: true },
        { name: 'n', rep: 'integer', nullable: true },
      ],
      key: null,
      records: NEAR_TWINS.map((word) => [word, '1']),
    },
    {
      name: 'glyphs',
      fields: [
        { name: 'id', rep: 'integer', nullable: false },
        { name: 'text', rep: 'text', nullable: true, long: true },
      ],
      key: ['id'],
      records: [['1', ASTRAL_VALUE]],
    },
    {
      name: HOSTILE_CONTAINER,
      fields: [
        { name: 'id', rep: 'integer', nullable: false },
        { name: HOSTILE_FIELD, rep: 'text', nullable: true },
      ],
      key: ['id'],
      records: [
        ['1', HOSTILE_VALUE],
        ['2', null],
      ],
    },
  ],
}

/** Where the loader put the fixture. */
export interface LoadedFixture {
  /** The innermost namespace the containers are in (a database, or a database and schema). */
  namespace: ObjectRef
  /** The reference of each container, by its fixture name. */
  containers: Readonly<Record<string, ObjectRef>>
  /**
   * With the capability `objects.foreignKey`, for an engine whose references can cross from one
   * namespace into another: a container the loader makes outside `namespace` (in another schema of
   * the database, or another database of the server) with an integer key `id`, an integer field
   * `item_id` that references `items.id`, and the one record (1, 2). Absent where a reference
   * cannot leave its namespace.
   */
  outside?: ObjectRef
  /**
   * For an engine whose `ddl` port says `copiesBetweenDatabases`: a second database of the server
   * that the target's requests may change, with the namespaces `namespace` has below its database
   * and nothing the suite's names could meet (it puts a copy of `items` there and removes it).
   */
  otherDatabase?: ObjectRef
  /**
   * With the capability `edit.explicitIdentity`: an empty container the loader makes in the
   * engine's own terms, with an integer key `id` whose identity is 'on-request' and a text field
   * `name`.
   */
  numbered?: ObjectRef
  /**
   * With the capability `edit.version`: a container the loader makes in the engine's own terms,
   * with an integer key `id`, a text field `name`, whatever holds the version, and the one record
   * (1, 'first').
   */
  versioned?: ObjectRef
}

/** One value of a type: what is written, and what the server gives back when that differs. */
export interface TypeSample {
  value: Cell
  /** The server's own text for the value; `value` when absent. */
  stored?: Cell
  /** Equality with the written value does not find the record (an approximate number). */
  inexact?: boolean
}

export interface TypedField {
  /** The field's name in the typed container. */
  field: string
  /** The type as the type catalogue lists it. */
  listed: string
  samples: readonly TypeSample[]
  /**
   * The field is declared with a type the loader defined on top of `listed` (an alias type, a
   * domain), named here as the catalogue prints it: the type catalogue must describe it as its
   * base type, not as an unknown one. An engine with such types has at least one such field.
   */
  userType?: string
  /**
   * The operands of an operator when the first sample would not do as one (a pattern, a member, a
   * document to contain): by operator id, one cell, or a list of cells.
   */
  operands?: Readonly<Record<string, Cell | readonly Cell[]>>
}

/** A container with one field per listed type and an integer key the suite numbers itself. */
export interface TypedFixture {
  container: ObjectRef
  /** The name of the integer key field. */
  key: string
  fields: readonly TypedField[]
  /** The listed types the loader has no field for, each with the reason: the explicit skip-list. */
  skipped: readonly { listed: string; reason: string }[]
}

/** What an engine package's test support hands the suite. */
export interface ConformanceTarget {
  engine: Engine
  /** An open request of a login that owns the fixture, in the given scope. */
  request(scope: Scope): OpenRequest
  /**
   * Credentials the server refuses. Absent exactly when the engine has no accounts
   * (`EngineDescriptor.authentication` 'none').
   */
  wrongCredentials?: Credentials
  /** Creates the fixture afresh, replacing what an earlier call made. */
  load(fixture: FixtureDefinition): Promise<LoadedFixture>
  /** Creates the typed container for these types of the type catalogue, empty, replacing an earlier one. */
  loadTyped(listed: readonly string[]): Promise<TypedFixture>
  /** Removes everything the loader made. */
  unload(): Promise<void>
  /** Text in the engine's query language, for the tests of `Session.execute`. */
  native: {
    language: string
    /** Returns one row with the one value `1`. */
    selectOne: string
    /** Fails to parse. */
    syntaxError: string
    /** Runs for at least fifteen seconds unless it is cancelled, and fails when it is. */
    slow: string
    /** A condition over `items` for a raw filter that accepts exactly the items with qty over 250. */
    rawFilter: string
    /**
     * Text of several lines that fails on the given line (1-based): the error must name that line,
     * by `EngineError.line` or by a `position` on it. Absent for an engine whose server names no place.
     */
    failsOnLine?: { text: string; line: number }
    /**
     * Statements with one parameter that answer one row with that parameter: as text, and as bytes.
     * Absent for an engine whose sessions take no parameters.
     */
    echo?: { text: string; bytes: string }
    /**
     * Statements that would change the container `items` (they are never run), each with what it
     * changes: for an engine whose query language has `changes`. Absent for one that has not.
     */
    changing?: (items: ObjectRef) => readonly { text: string; effect: 'structure' | 'data' }[]
    /** Removes every record of `tags`, for the tests of a read-only statement (`ExecuteOptions.readOnly`). */
    removeTags: string
    /**
     * `selectOne` and `removeTags` as one text of two statements. Absent for an engine without the
     * capability `query.readOnly`.
     */
    readThenRemove?: string
  }
}
