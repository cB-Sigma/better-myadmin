/**
 * The lexer and the splitter against PostgreSQL itself, over PostgreSQL's own regression scripts
 * (test/fixtures/pg-regress):
 *
 * 1. every statement the splitter returns is scanned by the server's scanner (libpg_query, the
 *    PostgreSQL 18 parser compiled to WebAssembly) and must give the same tokens;
 * 2. every statement must parse as exactly one statement, or fail to parse without being a
 *    fragment of a longer statement or holding more than one;
 * 3. every statement must be among those psql 19 really sent to a PostgreSQL 19 server for the
 *    same file (recorded by scripts/psql-oracle.sh), with the exceptions listed and explained below.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { loadModule, parseSync, scanSync } from 'libpg-query'
import { beforeAll, describe, expect, it } from 'vitest'
import { type SqlStatement, type Token, keywordCategory, lex, split } from '../src/index.ts'
import { statementKey } from './oracle.ts'

const dir = new URL('./fixtures/pg-regress/sql/', import.meta.url)
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.sql'))
  .sort()
const corpus = files.map((file) => {
  const text = readFileSync(new URL(file, dir), 'utf8')
  return { file, text, statements: split(text) }
})
const total = corpus.reduce((n, f) => n + f.statements.length, 0)
const hasVariable = (s: SqlStatement) => lex(s.text).some((t) => t.kind === 'psqlVariable')
const at = (file: string, s: SqlStatement) =>
  `${file}:${s.line} ${s.text.slice(s.bodyStart - s.start, s.bodyStart - s.start + 70).replace(/\s+/g, ' ')}`

beforeAll(async () => {
  await loadModule()
})

/** UTF-8 byte offsets, as the scanner reports them, for UTF-16 offsets. */
function byteOffsets(text: string): (offset: number) => number {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: an ASCII test
  if (/^[\x00-\x7f]*$/.test(text)) return (o) => o
  const map = new Uint32Array(text.length + 1)
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    map[i] = bytes
    const code = text.codePointAt(i)!
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    if (code >= 0x10000) {
      i++
      map[i] = bytes
    }
  }
  map[text.length] = bytes
  return (o) => map[o]!
}

const CATEGORY_NAMES: Record<string, string> = {
  unreserved: 'UNRESERVED_KEYWORD',
  colName: 'COL_NAME_KEYWORD',
  typeFuncName: 'TYPE_FUNC_NAME_KEYWORD',
  reserved: 'RESERVED_KEYWORD',
}

/** The scanner's token class, in this package's terms. */
function expectedKinds(name: string, keyword: string): string[] {
  if (keyword !== 'NO_KEYWORD') return ['keyword']
  switch (name) {
    case 'SQL_COMMENT':
      return ['lineComment']
    case 'C_COMMENT':
      return ['blockComment']
    case 'ICONST':
    case 'FCONST':
      return ['number']
    case 'SCONST':
      return ['string', 'dollarString']
    case 'BCONST':
    case 'XCONST':
    case 'USCONST':
      return ['string']
    case 'IDENT':
      return ['identifier', 'quotedIdentifier']
    case 'UIDENT':
      return ['quotedIdentifier']
    case 'PARAM':
      return ['parameter']
    default:
      // operators and single characters, any character the grammar has no use for included; the
      // binding names most of them UNKNOWN, as it does U&'…' and U&"…"
      return ['operator', 'punctuation', 'string', 'quotedIdentifier', 'error']
  }
}

describe(`PostgreSQL regression scripts (${files.length} files)`, () => {
  it('holds the whole corpus', () => {
    expect(files.length).toBe(245)
    expect(total).toBe(55209)
  })

  it("gives the tokens of the server's scanner", () => {
    const mismatches: string[] = []
    const newKeywords = new Set<string>()
    const scannerErrors = new Map<string, number>()
    let compared = 0
    for (const { file, statements } of corpus) {
      for (const s of statements) {
        let theirs: ReturnType<typeof scanSync>['tokens']
        try {
          theirs = scanSync(s.text).tokens
        } catch (error) {
          // the scripts test lexical errors too; the scanner stops at the first one
          const message = (error as Error).message.replace(/ at or near .*$/s, '')
          scannerErrors.set(message, (scannerErrors.get(message) ?? 0) + 1)
          continue
        }
        compared++
        const ours = lex(s.text, { psql: false }).filter((t) => t.kind !== 'whitespace')
        const bytes = byteOffsets(s.text)
        let problem = ours.length === theirs.length ? '' : `${ours.length} tokens, scanner ${theirs.length}`
        for (let i = 0; problem === '' && i < ours.length; i++) {
          const o = ours[i] as Token
          const t = theirs[i]!
          if (bytes(o.start) !== t.start || bytes(o.end) !== t.end) {
            problem = `token ${i} ${JSON.stringify(o.text)} is ${JSON.stringify(t.text)} for the scanner`
          } else if (o.kind === 'keyword' && t.keywordName === 'NO_KEYWORD' && t.tokenName === 'IDENT') {
            // a keyword PostgreSQL 19 added: the scanner is PostgreSQL 18's
            newKeywords.add(o.text.toLowerCase())
          } else if (!expectedKinds(t.tokenName, t.keywordName).includes(o.kind)) {
            problem = `token ${i} ${JSON.stringify(o.text)} is ${o.kind}, scanner ${t.tokenName}/${t.keywordName}`
          } else if (o.kind === 'keyword' && CATEGORY_NAMES[o.category!] !== t.keywordName) {
            problem = `keyword ${o.text} is ${o.category}, scanner ${t.keywordName}`
          }
        }
        if (problem !== '') mismatches.push(`${at(file, s)}: ${problem}`)
      }
    }
    expect(mismatches).toEqual([])
    // the statements the scanner itself rejects: the scripts' own tests of lexical errors
    expect(Object.fromEntries([...scannerErrors].sort())).toEqual({
      'invalid Unicode escape': 2,
      'invalid Unicode escape value': 1,
      'invalid Unicode surrogate pair': 5,
      'invalid binary integer': 1,
      'invalid hexadecimal integer': 1,
      'invalid octal integer': 1,
      'parameter number too large': 1,
      'trailing junk after numeric literal': 20,
      'zero-length delimited identifier': 1,
    })
    expect(compared).toBe(total - 33)
    // keywords of PostgreSQL 19 that 18 scans as plain identifiers
    for (const word of newKeywords) expect(keywordCategory(word)).toBeDefined()
    expect([...newKeywords].sort()).toMatchInlineSnapshot(`
      [
        "ignore",
        "lsn",
        "repack",
        "respect",
      ]
    `)
  })

  it('returns statements the parser takes as one statement each', () => {
    const several: string[] = []
    const fragments: string[] = []
    const merged: string[] = []
    let parsed = 0
    let rejected = 0
    let withVariable = 0
    for (const { file, text, statements } of corpus) {
      statements.forEach((s, i) => {
        try {
          const count = (parseSync(s.text).stmts ?? []).length
          if (count === 1) parsed++
          else several.push(`${at(file, s)}: ${count} statements`)
          return
        } catch {
          // a syntax the PostgreSQL 18 parser rejects: a psql variable, a deliberate error in the
          // script, or PostgreSQL 19 syntax. The third test checks these against a real server.
          rejected++
          if (hasVariable(s)) withVariable++
        }
        // cut too early? then this statement and the next would parse together as one
        const next = statements[i + 1]
        if (next !== undefined && next.start >= s.terminatorEnd) {
          try {
            if ((parseSync(text.slice(s.start, next.end)).stmts ?? []).length === 1)
              fragments.push(at(file, s))
          } catch {}
        }
        // cut too late? then the scanner sees a semicolon outside parentheses and function bodies
        try {
          let depth = 0
          let semicolon = false
          for (const t of scanSync(s.text).tokens) {
            if (t.text === '(') depth++
            else if (t.text === ')') depth = Math.max(0, depth - 1)
            else if (t.text === ';' && depth === 0) semicolon = true
          }
          if (semicolon && !/\bbegin\s+atomic\b/i.test(s.text)) merged.push(at(file, s))
        } catch {}
      })
    }
    expect(several).toEqual([])
    expect(fragments).toEqual([])
    expect(merged).toEqual([])
    expect({ parsed, rejected, withVariable }).toMatchInlineSnapshot(`
      {
        "parsed": 54506,
        "rejected": 703,
        "withVariable": 313,
      }
    `)
  })

  it('returns the statements psql sends', () => {
    const sent = new Set(
      readFileSync(new URL('./fixtures/psql-sent.txt', import.meta.url), 'utf8')
        .split('\n')
        .filter((line) => line !== '' && !line.startsWith('#')),
    )
    const missing: Record<string, number> = {}
    let found = 0
    let withVariable = 0
    for (const { file, statements } of corpus) {
      for (const s of statements) {
        // psql replaces :variables before sending, so the text differs
        if (hasVariable(s)) withVariable++
        else if (sent.has(statementKey(s.text))) found++
        else missing[file] = (missing[file] ?? 0) + 1
      }
    }
    expect({ found, withVariable }).toMatchInlineSnapshot(`
      {
        "found": 54596,
        "withVariable": 352,
      }
    `)
    // Statements psql did not send as they stand in the file, each for a reason in psql or in the
    // recording run, none of them a difference in where a statement ends:
    expect(missing).toEqual({
      // the script leaves with \quit at its top: the locale or setting it tests is not there
      'collate.linux.utf8.sql': 44,
      'collate.windows.win1252.sql': 27,
      'numa.sql': 1,
      'prepared_xacts.sql': 77,
      // statements joined by \; are sent in one message; here each is a statement of its own
      'copyselect.sql': 10,
      'transactions.sql': 30,
      // \; groups, \gdesc and \parse (the statement is described or prepared, never run), the
      // branches of \if that are not taken, and a BEGIN ATOMIC body with an \if inside
      'psql.sql': 63,
      'psql_pipeline.sql': 2,
      // SET log_min_messages TO 'fatal' turns the statement log off for a few statements
      'guc.sql': 7,
    })
  })
})

describe('pg_dump output', () => {
  for (const name of ['pg-dump-19.sql', 'pg-dump-19-inserts.sql']) {
    it(`${name}: every statement parses as one statement`, () => {
      const text = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
      const statements = split(text)
      expect(statements.length).toBeGreaterThan(30)
      for (const s of statements) {
        expect((parseSync(s.text).stmts ?? []).length, s.text).toBe(1)
        expect(s.terminator).toBe(';')
      }
      // the whole file, with psql's lines and the COPY data blanked out, splits where the parser does
      let sql = text
      const blank = (from: number, to: number) => {
        sql = sql.slice(0, from) + sql.slice(from, to).replace(/[^\n]/g, ' ') + sql.slice(to)
      }
      for (const t of lex(text)) if (t.kind === 'psqlCommand' || t.kind === 'copyData') blank(t.start, t.end)
      const bytes = byteOffsets(sql)
      const theirs = (parseSync(sql).stmts ?? []).map((s) => {
        const from = s.stmt_location ?? 0
        return { from, to: from + (s.stmt_len ?? 0) }
      })
      expect(theirs.length).toBe(statements.length)
      statements.forEach((s, i) => {
        // the parser's range starts after the previous semicolon and ends before this one
        expect(theirs[i]!.from).toBeLessThanOrEqual(bytes(s.bodyStart))
        expect(theirs[i]!.to).toBe(bytes(s.end))
      })
    })
  }
})
