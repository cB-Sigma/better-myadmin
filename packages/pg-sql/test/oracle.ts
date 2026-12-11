import { createHash } from 'node:crypto'
import { lex } from '../src/index.ts'

/** A statement reduced to its tokens: whitespace, comments and the final semicolon do not count. */
export function normalise(statement: string): string {
  return lex(statement, { psql: false })
    .filter((t) => t.kind !== 'whitespace' && t.kind !== 'lineComment' && t.kind !== 'blockComment')
    .map((t) => t.text)
    .join(' ')
    .replace(/( ;)+$/, '')
}

/** The key of a statement in test/fixtures/psql-sent.txt. */
export function statementKey(statement: string): string {
  return createHash('sha1').update(normalise(statement)).digest('hex').slice(0, 10)
}
