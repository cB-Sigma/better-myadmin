import { keywords, quoteIdent, split } from '@bettermyadmin/pg-sql'
import { SQLDialect } from '@codemirror/lang-sql'
import type { EditorDialect } from '../language.ts'

/** The names of PostgreSQL's built-in types (and their aliases), coloured as types. */
const TYPES =
  'bigint bigserial bit bool boolean box bpchar bytea char character cidr circle date daterange decimal ' +
  'double float4 float8 inet int int2 int4 int4range int8 int8range integer interval json jsonb jsonpath ' +
  'line lseg macaddr macaddr8 money name numeric numrange oid path pg_lsn point polygon real regclass ' +
  'regproc regtype serial serial2 serial4 serial8 smallint smallserial text tid time timestamp ' +
  'timestamptz timetz tsquery tsrange tstzrange tsvector txid_snapshot uuid varbit varchar xid xml'

const types = new Set(TYPES.split(' '))

/**
 * PostgreSQL's lexical rules for CodeMirror (dollar quoting, `::` casts, its operator characters, no
 * `@variables`), with the keyword list of the server's own grammar (packages/pg-sql, from kwlist.h)
 * in place of the list a language pack ships.
 */
const dialect = SQLDialect.define({
  charSetCasts: true,
  doubleDollarQuotedStrings: true,
  operatorChars: '+-*/<>=~!@#%^&|`?',
  specialVar: '',
  keywords: keywords()
    .map((k) => k.word)
    .filter((k) => !types.has(k))
    .join(' '),
  types: TYPES,
})

/**
 * PostgreSQL in the editor. Loaded on demand: an installation without a PostgreSQL server never
 * downloads it.
 */
export const postgresql: EditorDialect = {
  id: 'sql-postgresql',
  dialect,
  // quoted only when it has to be, as psql and pg_dump write names
  quoteIdentifier: quoteIdent,
  statements: (text) => split(text).map((s) => ({ text: s.text, from: s.start, to: s.end })),
  docs: null,
}
