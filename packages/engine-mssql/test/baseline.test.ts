/**
 * The engine's own queries are written for SQL Server 2012: nothing in the query text of
 * src/server may need a later release. This reads every string and template literal of those
 * files as T-SQL and refuses the functions, clauses and catalogue columns that came after 2012.
 * Text for a newer server goes in src/server/gated/, which is not read here, and is used behind
 * a check of the server's version.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { type Token, isTrivia, lexTsql } from '@bettermyadmin/mssql-sql'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/** Functions by the release that brought them; found as a word followed by `(`. */
const LATER_FUNCTIONS: Record<string, string> = {
  datediff_big: '2016',
  compress: '2016',
  decompress: '2016',
  string_split: '2016',
  string_escape: '2016',
  isjson: '2016',
  json_value: '2016',
  json_query: '2016',
  json_modify: '2016',
  openjson: '2016',
  string_agg: '2017',
  trim: '2017',
  concat_ws: '2017',
  translate: '2017',
  approx_count_distinct: '2019',
  greatest: '2022',
  least: '2022',
  datetrunc: '2022',
  generate_series: '2022',
  json_object: '2022',
  json_array: '2022',
  json_path_exists: '2022',
}

/** Catalogue views and columns that a 2012 server does not have; found as a bare word. */
const LATER_NAMES: Record<string, string> = {
  is_memory_optimized: '2014',
  durability_desc: '2014',
  is_hidden: '2016',
  generated_always_type: '2016',
  temporal_type: '2016',
  history_table_id: '2016',
  is_external: '2016',
  is_masked: '2016',
  periods: '2016',
  external_tables: '2016',
  security_policies: '2016',
  is_node: '2017',
  is_edge: '2017',
  graph_type: '2017',
  is_dropped_ledger_column: '2022',
  ledger_type: '2022',
}

/** What a piece of query text uses that SQL Server 2012 does not have. */
function laterThan2012(text: string): string[] {
  const words: Token[] = lexTsql(text).filter((t) => !isTrivia(t))
  const found: string[] = []
  const word = (i: number) => (words[i]?.kind === 'word' ? (words[i] as Token).text.toLowerCase() : '')
  for (let i = 0; i < words.length; i++) {
    const w = word(i)
    if (w === '') continue
    if (words[i + 1]?.text === '(' && LATER_FUNCTIONS[w] !== undefined) {
      found.push(`${w.toUpperCase()}() (${LATER_FUNCTIONS[w]})`)
    }
    if (LATER_NAMES[w] !== undefined) found.push(`${w} (${LATER_NAMES[w]})`)
    if (w === 'create' && word(i + 1) === 'or' && word(i + 2) === 'alter')
      found.push('CREATE OR ALTER (2016)')
    if (w === 'drop' && word(i + 2) === 'if' && word(i + 3) === 'exists')
      found.push('DROP … IF EXISTS (2016)')
    if (w === 'at' && word(i + 1) === 'time' && word(i + 2) === 'zone') found.push('AT TIME ZONE (2016)')
    if (w === 'for' && word(i + 1) === 'json') found.push('FOR JSON (2016)')
    if (w === 'distinct' && word(i + 1) === 'from' && (word(i - 1) === 'is' || word(i - 2) === 'is')) {
      found.push('IS DISTINCT FROM (2022)')
    }
  }
  return found
}

/** The text of every string and template literal of a source file, with its line. */
function literals(file: string, source: string): { line: number; text: string }[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const out: { line: number; text: string }[] = []
  const add = (node: ts.Node, text: string) =>
    out.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text })
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) add(node, node.text)
    else if (ts.isTemplateExpression(node)) {
      // what is put in between is a name or a value: a space keeps the words around it apart
      add(node, [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(' x '))
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

const dir = new URL('../src/server/', import.meta.url)
const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))

describe('the SQL Server 2012 baseline', () => {
  it('knows what came later', () => {
    expect(laterThan2012("SELECT STRING_AGG(name, ',') FROM sys.tables")).toEqual(['STRING_AGG() (2017)'])
    expect(laterThan2012('SELECT TRIM(a), LTRIM(RTRIM(b)) FROM t')).toEqual(['TRIM() (2017)'])
    expect(laterThan2012('DROP TABLE IF EXISTS t; CREATE OR ALTER VIEW v AS SELECT 1')).toEqual([
      'DROP … IF EXISTS (2016)',
      'CREATE OR ALTER (2016)',
    ])
    expect(laterThan2012('SELECT c.is_hidden FROM sys.columns AS c FOR JSON PATH')).toEqual([
      'is_hidden (2016)',
      'FOR JSON (2016)',
    ])
    expect(laterThan2012('SELECT d AT TIME ZONE @z WHERE a IS NOT DISTINCT FROM b')).toEqual([
      'AT TIME ZONE (2016)',
      'IS DISTINCT FROM (2022)',
    ])
    // a word in a string or a comment is not a use, nor is a name without its call
    expect(laterThan2012("SELECT 'TRIM(x)' AS [STRING_AGG(y)], translate -- CONCAT_WS(a)")).toEqual([])
    expect(laterThan2012("IF OBJECT_ID('t') IS NOT NULL DROP TABLE t")).toEqual([])
  })

  it('reads the query text of the engine', () => {
    expect(files).toContain('catalog.ts')
    const all = files.flatMap((f) => literals(f, readFileSync(new URL(f, dir), 'utf8')))
    expect(all.filter((l) => /\bsys\.(all_)?objects\b/.test(l.text)).length).toBeGreaterThan(3)
  })

  for (const file of files) {
    it(`${file} asks nothing a 2012 server does not have`, () => {
      const found = literals(file, readFileSync(new URL(file, dir), 'utf8')).flatMap((l) =>
        laterThan2012(l.text).map((what) => `${file}:${l.line} ${what}`),
      )
      expect(found).toEqual([])
    })
  }
})
