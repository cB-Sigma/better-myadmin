/**
 * The table or view a statement would change (`QueryLanguagePort.changes`): what tracking keeps a
 * record of a container's changes from. Read from the statement's leading words; the names are
 * looked up the way SQLite resolves them (temp first, then main, then what is attached), so the
 * container is named as the catalogue names it. A statement that cannot be read, or changes
 * nothing that has a name, answers with nothing.
 */
import type { StatementChange } from '@bettermyadmin/engine-api/server'
import {
  type Significant,
  quoteSqliteName,
  statementTokens,
  unquoteSqliteName,
} from '@bettermyadmin/sqlite-sql'
import { schemasOf } from './catalog.ts'
import type { SqliteSession } from './session.ts'

interface Found {
  effect: 'structure' | 'data'
  operation: string
  /** `[schema, name]` or `[name]`, as written. */
  name: string[]
  /** A table or view that does not exist yet. */
  creates?: 'table' | 'view'
  /** The name is an index's or a trigger's: the change is of the table it belongs to. */
  via?: 'index' | 'trigger'
  temporary?: boolean
}

const isName = (s: Significant | undefined): s is Significant =>
  s !== undefined && ['word', 'quoted', 'bracketed', 'backtick', 'string'].includes(s.token.kind)

/** The (possibly qualified) name at `i`. */
function nameAt(sig: readonly Significant[], i: number): string[] | null {
  const first = sig[i]
  if (!isName(first)) return null
  const second = sig[i + 2]
  if (sig[i + 1]?.token.text === '.' && isName(second))
    return [unquoteSqliteName(first.token.text), unquoteSqliteName(second.token.text)]
  return [unquoteSqliteName(first.token.text)]
}

export function changedObject(statement: string): Found | null {
  const sig = statementTokens(statement)
  let i = 0
  const word = (n = 0) => sig[i + n]?.word ?? ''
  const skip = (...words: string[]) => {
    if (!words.every((w, k) => word(k) === w)) return false
    i += words.length
    return true
  }
  if (word() === 'explain') return null
  if (word() === 'with') {
    // the statement after the common table expressions: its verb stands outside every parenthesis
    i = sig.findIndex(
      (s, k) =>
        k > 0 &&
        s.depth === 0 &&
        ['insert', 'replace', 'update', 'delete', 'select', 'values'].includes(s.word),
    )
    if (i === -1) return null
  }
  const found = (effect: Found['effect'], operation: string, more: Partial<Found> = {}): Found | null => {
    const name = nameAt(sig, i)
    return name === null ? null : { effect, operation, name, ...more }
  }
  if (skip('insert') || skip('replace')) {
    const operation = sig[i - 1]?.word === 'replace' ? 'REPLACE' : 'INSERT'
    if (skip('or')) i++
    return skip('into') ? found('data', operation) : null
  }
  if (skip('update')) {
    if (skip('or')) i++
    return found('data', 'UPDATE')
  }
  if (skip('delete', 'from')) return found('data', 'DELETE')
  if (skip('alter', 'table')) return found('structure', 'ALTER TABLE')
  if (skip('drop')) {
    const what = word()
    if (!['table', 'view', 'index', 'trigger'].includes(what)) return null
    i++
    skip('if', 'exists')
    return found(
      'structure',
      `DROP ${what.toUpperCase()}`,
      what === 'index' || what === 'trigger' ? { via: what } : {},
    )
  }
  if (skip('create')) {
    const temporary = skip('temp') || skip('temporary')
    const unique = skip('unique')
    const what = word()
    if (!['table', 'view', 'index', 'trigger'].includes(what) || (unique && what !== 'index')) return null
    i++
    skip('if', 'not', 'exists')
    if (what === 'table' || what === 'view')
      return found('structure', `CREATE ${what.toUpperCase()}`, { creates: what, temporary })
    // an index or a trigger names its table after ON
    const own = nameAt(sig, i)
    const on = sig.findIndex((s, k) => k > i && s.depth === 0 && s.word === 'on')
    const table = on === -1 ? null : nameAt(sig, on + 1)
    if (own === null || table === null) return null
    const schema = own.length === 2 ? own[0] : temporary ? 'temp' : table.length === 2 ? table[0] : undefined
    return {
      effect: 'structure',
      operation: `CREATE ${what.toUpperCase()}`,
      name:
        schema === undefined
          ? [table[table.length - 1] as string]
          : [schema, table[table.length - 1] as string],
    }
  }
  return null
}

export async function sqliteChanges(statement: string, s: SqliteSession): Promise<StatementChange[]> {
  const found = changedObject(statement)
  if (found === null || s.database === null) return []
  try {
    const schemas = await schemasOf(s)
    const wanted = found.name.length === 2 ? (found.name[0] as string) : null
    const name = found.name[found.name.length - 1] as string
    const inOrder = ['temp', ...schemas.filter((n) => n !== 'temp')].filter(
      (n) => wanted === null || n.toLowerCase() === wanted.toLowerCase(),
    )
    let at: { schema: string; name: string; kind: string } | null = null
    if (found.creates !== undefined) {
      const schema = wanted !== null ? inOrder[0] : found.temporary === true ? 'temp' : 'main'
      at = schema === undefined ? null : { schema, name, kind: found.creates }
    } else {
      for (const schema of inOrder) {
        let table = name
        if (found.via !== undefined) {
          const [part] = await s.rows(
            `SELECT tbl_name FROM ${quoteSqliteName(schema)}.sqlite_schema WHERE type = ?1 AND lower(name) = lower(?2)`,
            [found.via, name],
            'changes',
          )
          if (part === undefined) continue
          table = String(part[0])
        }
        const [row] = await s.rows(
          'SELECT schema, name, type FROM pragma_table_list(?1) WHERE lower(schema) = lower(?2)',
          [table, schema],
          'changes',
        )
        if (row === undefined) continue
        at = { schema: String(row[0]), name: String(row[1]), kind: row[2] === 'view' ? 'view' : 'table' }
        break
      }
    }
    if (at === null) return []
    return [
      {
        container: {
          server: s.server.index,
          path: [
            { kind: 'database', name: s.database },
            { kind: 'schema', name: at.schema },
            { kind: at.kind, name: at.name },
          ],
        },
        effect: found.effect,
        operation: found.operation,
      },
    ]
  } catch {
    // a name that cannot be looked up (a connection in trouble) is not attributed
    return []
  }
}
