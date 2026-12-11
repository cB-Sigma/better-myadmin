import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { Definition, DefinitionsPort } from '@bettermyadmin/engine-api/server'
import { MYSQL_SQL } from '../descriptor/index.ts'
import { MysqlEngineError } from '../language/engine-error.ts'
import { type My, ident, my } from './table.ts'

/**
 * The statements that recreate an object, as the server itself writes them (`SHOW CREATE …`): the
 * definitions port of the MySQL-family engine. The server has no switches for them, so the port
 * declares none.
 *
 * A database is its `CREATE DATABASE` statement alone; the objects inside it are asked for one by
 * one (a whole dump with its ordering and data is the `nativeDump` port's, which the engine does
 * not have yet).
 */

const bad = (message: string) => new MysqlEngineError('other', message)

/** `SHOW CREATE <what>`: the keyword, and the column of the answer that holds the statement. */
const SHOW: Readonly<Record<string, readonly [keyword: string, column: number, body: boolean]>> = {
  table: ['TABLE', 1, false],
  view: ['VIEW', 1, false],
  sequence: ['SEQUENCE', 1, false],
  function: ['FUNCTION', 2, true],
  procedure: ['PROCEDURE', 2, true],
  trigger: ['TRIGGER', 2, true],
  event: ['EVENT', 3, true],
}

/** A delimiter the body does not contain, for a statement whose body holds semicolons. */
function delimiterFor(body: string): string {
  let d = '$$'
  while (body.includes(d)) d += '$'
  return d
}

async function definition(m: My, r: ObjectRef): Promise<Definition> {
  if (r.server !== m.server) throw bad('The reference belongs to another server')
  const [first, second, third] = r.path
  if (first === undefined || first.kind !== 'database') throw bad('The reference names no database')
  const done = (text: string, warnings: string[] = []): Definition => ({
    query: { language: MYSQL_SQL, text },
    warnings,
  })
  const read = async (sql: string, column: number): Promise<string | null> => {
    const set = (await m.conn.query(sql, 'engine.definition', false)).resultSets[0]
    const value = set?.rows[0]?.[column]
    return value === null || value === undefined ? null : value.toString('utf8')
  }
  if (second === undefined) {
    const text = await read(`SHOW CREATE DATABASE ${ident(first.name)}`, 1)
    if (text === null) throw bad('The server gave no definition of the database')
    return done(`${text};\n`)
  }
  // a trigger is named below its table and lives in the database
  const leaf = third ?? second
  if (r.path.length > 3 || (third !== undefined && third.kind !== 'trigger')) {
    throw bad(`The MySQL engine writes no definition of a ${leaf.kind}`)
  }
  const show = SHOW[leaf.kind]
  if (show === undefined) throw bad(`The MySQL engine writes no definition of a ${leaf.kind}`)
  const [keyword, column, body] = show
  const text = await read(`SHOW CREATE ${keyword} ${ident(first.name)}.${ident(leaf.name)}`, column)
  if (text === null) {
    // the server shows the header of a routine to an account that may run it, and hides the body
    return done('', [`The account may not read the definition of this ${leaf.kind}`])
  }
  if (!body) return done(`${text};\n`)
  const d = delimiterFor(text)
  return done(`DELIMITER ${d}\n${text}${d}\nDELIMITER ;\n`)
}

export function createMysqlDefinitionsPort(): DefinitionsPort {
  return {
    options: () => [],
    definition: (s, r) => definition(my(s), r),
  }
}
