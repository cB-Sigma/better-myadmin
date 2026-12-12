/**
 * Scripts run through sqlcmd to learn where it cuts batches (scripts/sqlcmd-oracle.ts records what
 * the server received; test/differential.test.ts compares the splitter with the record).
 *
 * `R` is a statement that writes the text of the batch it is in to a table, so a batch is seen
 * only if it holds one and runs. Scripts are ASCII: the question is where the cuts are.
 */
export const RECORDER =
  'INSERT INTO dbo.batches SELECT text FROM sys.dm_exec_sql_text((SELECT sql_handle FROM sys.dm_exec_requests WHERE session_id = @@SPID))'

const R = RECORDER

export interface SqlcmdCase {
  name: string
  script: string
}

export const SQLCMD_CASES: readonly SqlcmdCase[] = [
  { name: 'no GO', script: `SELECT 1; ${R}` },
  { name: 'GO between batches', script: `SELECT 1; ${R}\nGO\nSELECT 2; ${R}\nGO\n` },
  { name: 'last batch without GO', script: `SELECT 1; ${R}\nGO\nSELECT 2; ${R}` },
  { name: 'letter case and white space', script: `${R}\ngo\n${R} --2\n  Go  \n${R} --3\n\tgO\t\n${R} --4\n` },
  { name: 'CRLF line ends', script: `SELECT 1; ${R}\r\nGO\r\nSELECT 2;\r\n${R}\r\nGO\r\n` },
  { name: 'blank lines around a batch', script: `\n\n  ${R}  \n\nGO\n\n\n${R} --2\n\n` },
  { name: 'empty batches', script: `GO\nGO\n${R}\nGO\nGO\n\nGO\n${R} --2\nGO` },
  { name: 'count', script: `${R}\nGO 3\n${R} --2\nGO 0\n${R} --3\nGO \t 02\n` },
  { name: 'count of one', script: `${R}\nGO 1\n${R} --2\ngo 2` },
  {
    name: 'comment after GO',
    script: `${R}\nGO -- next\n${R} --2\nGO--next\n${R} --3\nGO 2 -- twice\n${R} --4\nGO 2--twice\n`,
  },
  { name: 'GO after other text on the line', script: `SELECT 1 GO; ${R}\nGO\nSELECT 1\n AS GO; ${R}\n` },
  {
    name: 'a name that starts with GO',
    script: `SELECT 1 AS\nGO2; ${R}\nGO\nSELECT 1 AS\nGOTO_; ${R}\nGO\nSELECT 1 AS\n[GO]; ${R}\n`,
  },
  { name: 'GO in a string', script: `SELECT 'a\nGO\nb'; ${R}\nGO\n${R} --2\n` },
  {
    name: 'GO in a string with doubled quotes',
    script: `SELECT 'it''s\nGO\n''', N'\nGO\n'; ${R}\nGO\n${R} --2\n`,
  },
  { name: 'GO in a quoted name', script: `SELECT 1 AS "a\nGO\nb", 2 AS "c""\nGO\n"; ${R}\nGO\n${R} --2\n` },
  {
    name: 'GO in a bracketed name',
    script: `SELECT 1 AS [a\nGO\nb], 2 AS [c]]\nGO\n]; ${R}\nGO\n${R} --2\n`,
  },
  {
    name: 'GO in a block comment',
    script: `/* one\nGO\ntwo */ ${R}\nGO\nSELECT 1 /* a\nGO 2\n*/; ${R}\nGO\n`,
  },
  { name: 'GO in a line comment', script: `-- GO\n${R} -- GO\nGO\n--\n${R} --2\n` },
  {
    name: 'quotes inside other quotes',
    script: `SELECT 1 AS [it's], 2 AS "it's", '[', '"', ']'; ${R}\nGO\n${R} --2\nGO\n`,
  },
  { name: 'a quote in a comment', script: `-- it's\n${R}\nGO\n/* it's [ " */ ${R} --2\nGO\n${R} --3\n` },
  { name: 'comment marks in a string', script: `SELECT '--', '/*'; ${R}\nGO\nSELECT '*/'; ${R}\nGO\n` },
  { name: 'semicolon before the GO line', script: `${R};\nGO\n${R};\n;\nGO\n` },
  { name: 'GO after a block comment on its line', script: `${R}\n/* c */ GO\n${R} --2\n` },
  { name: 'GO after a block comment that ends on its line', script: `${R}\n/* a\nb */ GO\n${R} --2\n` },
  { name: 'GO after a block comment after other text', script: `${R} /* a\nb */ GO\n${R} --2\n` },
  { name: 'GO after other text and a block comment', script: `${R} /* a */ GO\n${R} --2\n` },
  { name: 'GO between block comments', script: `${R}\n/* a */ /* b */ GO\n${R} --2\n` },
  { name: 'GO with a count after a block comment', script: `${R}\n/* a */ GO 2\n${R} --2\n` },
  { name: 'GO after a block comment and no space', script: `${R}\n/* a */GO\n${R} --2\n` },
  { name: 'GO after white space and a block comment', script: `${R}\n  /* a */  GO\n${R} --2\n` },
  { name: 'GO before a block comment that goes on', script: `${R}\nGO /* a\nb */\n${R} --2\n` },
  { name: 'nested block comment', script: `/* a /* b */\nGO\n${R} --in\nGO\n*/ ${R}\nGO\n` },
  { name: 'GO with a semicolon', script: `${R}\nGO;\n${R} --2\nGO\n` },
  { name: 'GO with a word', script: `${R}\nGO\n${R} --2\nGO now\n${R} --3\nGO\n` },
  { name: 'GO with two counts', script: `${R}\nGO 1 2\n${R} --2\nGO\n` },
  { name: 'GO with a signed count', script: `${R}\nGO +2\n${R} --2\nGO\n` },
  { name: 'GO with a block comment', script: `${R}\nGO /* c */\n${R} --2\nGO\n` },
]
