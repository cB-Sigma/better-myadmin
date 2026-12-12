import { describe, expect, it } from 'vitest'
import { isComplete, splitStatements } from '../src/index.ts'

const texts = (script: string) => splitStatements(script).map((s) => s.text)

describe('splitStatements', () => {
  it('cuts at semicolons and leaves empty pieces out', () => {
    expect(texts('SELECT 1; SELECT 2;')).toEqual(['SELECT 1', 'SELECT 2'])
    expect(texts(';; SELECT 1 ;;\n; ')).toEqual(['SELECT 1'])
    expect(texts('')).toEqual([])
    expect(texts(' \n-- only a comment\n/* and another */ ; ')).toEqual([])
    expect(texts('SELECT 1')).toEqual(['SELECT 1'])
  })

  it('gives offsets that cut the statement out of the script', () => {
    const script = '  SELECT 1 ;\n\n-- about the next\nSELECT 2 -- trailing\n;'
    const parts = splitStatements(script)
    for (const p of parts) expect(script.slice(p.start, p.end)).toBe(p.text)
    // a comment before a statement stays with it; one after its last word does not
    expect(parts.map((p) => p.text)).toEqual(['SELECT 1', '-- about the next\nSELECT 2'])
  })

  it('does not cut inside strings, names and comments', () => {
    expect(texts(`SELECT 'a;b', "c;d", [e;f], \`g;h\` /* i;j */ -- k;l\n; SELECT 2`)).toEqual([
      `SELECT 'a;b', "c;d", [e;f], \`g;h\` /* i;j */ -- k;l`.replace(/ \/\* i;j \*\/ -- k;l$/, ''),
      'SELECT 2',
    ])
  })

  it('keeps the body of a trigger together', () => {
    const trigger = `CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN
  INSERT INTO log VALUES (CASE WHEN new.a THEN 'x' END);
  SELECT 1;
END`
    expect(texts(`${trigger};\nSELECT 2;`)).toEqual([trigger, 'SELECT 2'])
    expect(texts('create temp trigger x after insert on t begin select 1; end; select 2')).toEqual([
      'create temp trigger x after insert on t begin select 1; end',
      'select 2',
    ])
    expect(texts('EXPLAIN CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; END; SELECT 2')).toHaveLength(2)
    // END closes a transaction too, and a CASE: neither is the end of a trigger
    expect(texts('BEGIN; SELECT CASE WHEN 1 THEN 2 END; END; SELECT 3')).toHaveLength(4)
    // a quoted word is a name, never a keyword
    expect(texts('CREATE TABLE "trigger"(a); SELECT 1')).toHaveLength(2)
    expect(texts('CREATE "TRIGGER" x; SELECT 1')).toHaveLength(2)
  })

  it('gives a script that ends inside a trigger as one piece', () => {
    expect(texts('CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; SELECT 2;')).toEqual([
      'CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; SELECT 2;',
    ])
  })
})

describe('isComplete', () => {
  it('says whether the text ends where a statement ends', () => {
    expect(isComplete('SELECT 1;')).toBe(true)
    expect(isComplete('SELECT 1; -- done')).toBe(true)
    expect(isComplete('SELECT 1')).toBe(false)
    expect(isComplete('')).toBe(false)
    expect(isComplete('  ')).toBe(false)
    expect(isComplete(';')).toBe(true)
    expect(isComplete("SELECT ';")).toBe(false)
    expect(isComplete('SELECT 1; /* open;')).toBe(false)
    expect(isComplete('CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1;')).toBe(false)
    expect(isComplete('CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; END;')).toBe(true)
  })
})
