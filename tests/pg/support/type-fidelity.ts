import type pg from 'pg'
import { quoteIdent, rawQuery } from './client.ts'

/**
 * The type-fidelity harness (docs/architecture/18-multi-engine.md, testing): for one type and its
 * sample literals, what the code under test shows must be the server's own text.
 *
 * "The server's own text" is what the type's output function prints, which is what psql shows. It
 * is not always `value::text`: the cast prints a boolean as `true` (the output function: `t`),
 * strips the padding of `character(n)` and adds the netmask to an `inet` host address. The oracle here therefore calls the output function
 * (`pg_type.typoutput`) in SQL, independently of how the reader gets its values.
 *
 * The code under test is a {@link CellReader}. {@link directReader} reads through node-postgres in
 * raw-text mode, which proves the harness and the samples; the PostgreSQL engine's browse path
 * becomes a second reader when it exists.
 */
export interface CellReader {
  name: string
  /** The rows of `sql`, in column order: null for SQL NULL, else what a grid cell would show. */
  read(client: pg.Client, sql: string): Promise<Array<Array<string | null>>>
}

export const directReader: CellReader = {
  name: 'node-postgres, raw text',
  read: async (client, sql) => (await rawQuery(client, sql)).rows,
}

export interface BuiltinType {
  oid: string
  name: string
  /** pg_type.typtype: b(ase), r(ange), m(ultirange) */
  kind: string
  /** whether `=` exists for the type (json, xml, point and a few others have none) */
  hasEquality: boolean
  hasArray: boolean
  /** the output function, schema-qualified (`pg_catalog.boolout`) */
  output: string
  /** the type to cast to before calling it, when the function is another type's */
  outputVia: string | null
}

/** The built-in scalar types of the server: base, range and multirange, arrays aside. */
export async function builtinTypes(client: pg.Client): Promise<BuiltinType[]> {
  const r = await rawQuery(
    client,
    `SELECT t.oid::text, t.typname::text, t.typtype::text,
            EXISTS (SELECT 1 FROM pg_catalog.pg_operator o
                     WHERE o.oprname = '=' AND o.oprleft = t.oid AND o.oprright = t.oid)::text,
            (t.typarray <> 0)::text,
            t.typoutput::regproc::text,
            -- a type that borrows another's output function (refcursor prints with textout) is cast
            -- to that function's argument type; a polymorphic argument (anyrange) takes it as it is
            CASE WHEN p.proargtypes[0] <> t.oid AND a.typtype <> 'p' THEN pg_catalog.format_type(p.proargtypes[0], NULL) END
       FROM pg_catalog.pg_type t
       JOIN pg_catalog.pg_proc p ON p.oid = t.typoutput
       JOIN pg_catalog.pg_type a ON a.oid = p.proargtypes[0]
      WHERE t.typnamespace = 'pg_catalog'::regnamespace
        AND t.typtype IN ('b', 'r', 'm')
        AND t.typcategory <> 'A'
      ORDER BY t.typname`,
  )
  return r.rows.map(([oid, name, kind, eq, arr, out, via]) => ({
    oid: oid!,
    name: name!,
    kind: kind!,
    hasEquality: eq === 'true',
    hasArray: arr === 'true',
    // regproc prints a pg_catalog function without its schema when the name is unique
    output: out!.includes('.') ? out! : `pg_catalog.${out}`,
    outputVia: via ?? null,
  }))
}

/** `pg_catalog."name"`: the type without a modifier (so `bit` and `bpchar` take any length). */
export const typeSql = (name: string) => `pg_catalog.${quoteIdent(name)}`

export interface FidelityRow {
  literal: string
  /** what the reader showed for the scalar column */
  shown: string | null
  /** the output function's text in the same session (what psql prints) */
  text: string | null
  /** what the reader showed for `ARRAY[value, NULL, value]` (null when the type has no array type) */
  shownArray: string | null
  textArray: string | null
  /** the printed form sent back as a value of the type, and printed again (null without `readBack`) */
  reprinted: string | null
  /** whether that value equals the stored one (`t`); null when the type has no equality, or without `readBack` */
  sameValue: string | null
  /** `format_type()` of the result column, and of the type itself */
  columnType: string
  declaredType: string
}

/**
 * Stores each literal in a temporary table of the type and reads it back through `reader`.
 * The caller asserts on the rows (see type-fidelity.pg.test.ts). `readBack: false` leaves out the
 * two columns that feed the printed form to the type's input function again: under lossy display
 * settings that is not always possible (see SESSION_VARIANTS).
 */
export async function fidelityRows(
  client: pg.Client,
  reader: CellReader,
  type: BuiltinType,
  literals: string[],
  opts: { readBack?: boolean } = {},
): Promise<FidelityRow[]> {
  const readBack = opts.readBack ?? true
  const t = typeSql(type.name)
  const table = quoteIdent(`tf_${type.name}`)
  const arr = type.hasArray ? `${t}[]` : null
  await client.query(`CREATE TEMP TABLE ${table} (n integer, v ${t}${arr ? `, a ${arr}` : ''})`)
  try {
    let n = 0
    for (const literal of literals) {
      // a parameter of the type, sent as text: the type's own input function reads it (a cast from
      // text would not be the same thing: text::regclass takes no OID, for one)
      await client.query(
        arr
          ? `INSERT INTO ${table} VALUES ($1, $2::${t}, ARRAY[$2::${t}, NULL, $2::${t}])`
          : `INSERT INTO ${table} VALUES ($1, $2::${t})`,
        [String(n++), literal],
      )
    }
    const shown = await reader.read(client, `SELECT v${arr ? ', a' : ''} FROM ${table} ORDER BY n`)
    const oracle = await rawQuery(
      client,
      `SELECT ${type.output}(v${type.outputVia ? `::${type.outputVia}` : ''})::text, ${arr ? 'pg_catalog.array_out(a)::text' : 'NULL::text'} FROM ${table} ORDER BY n`,
    )
    // the printed form sent back as a parameter, as an edit of the cell would send it
    const back: Array<Array<string | null>> = []
    for (let i = 0; i < literals.length; i++) {
      if (!readBack) {
        back.push([null, null])
        continue
      }
      const r = await rawQuery(
        client,
        `SELECT ${type.output}(($2::${t})${type.outputVia ? `::${type.outputVia}` : ''})::text,
                ${type.hasEquality ? `($2::${t} = v)::text` : 'NULL::text'}
           FROM ${table} WHERE n = $1`,
        [String(i), oracle.rows[i]![0]!],
      )
      back.push(r.rows[0]!)
    }
    const meta = await rawQuery(client, `SELECT v FROM ${table} LIMIT 0`)
    const f = meta.fields[0]!
    const types = await rawQuery(
      client,
      'SELECT pg_catalog.format_type($1::oid, $2::integer), pg_catalog.format_type($3::oid, -1)',
      [String(f.dataTypeID), String(f.dataTypeModifier), type.oid],
    )
    return literals.map((literal, i) => ({
      literal,
      shown: shown[i]![0] ?? null,
      text: oracle.rows[i]![0] ?? null,
      shownArray: arr ? (shown[i]![1] ?? null) : null,
      textArray: oracle.rows[i]![1] ?? null,
      reprinted: back[i]![0] ?? null,
      sameValue: back[i]![1] ?? null,
      columnType: types.rows[0]![0]!,
      declaredType: types.rows[0]![1]!,
    }))
  } finally {
    await client.query(`DROP TABLE ${table}`)
  }
}
