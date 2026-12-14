/**
 * Find and replace, the normalization steps and the attribution of a batch to the tables it
 * changes, against a server.
 */
import { type ObjectRef, ref } from '@bettermyadmin/engine-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { admin, adminRows, dropDatabase, freshDatabase, harness, serverMajor } from './support.ts'

const DB = `bmas_ops_${process.pid}`
const h = harness(DB)
const table = (name: string, schema = 'app'): ObjectRef =>
  ref(1, ['database', DB], ['schema', schema], ['table', name])
const failure = async (fn: () => Promise<unknown>): Promise<string | null> => {
  try {
    await fn()
    return null
  } catch (e) {
    return (e as Error).message
  }
}

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    'CREATE SCHEMA app',
    // a case-insensitive column: the text is still matched as it is written
    `CREATE TABLE app.note (id int NOT NULL PRIMARY KEY, body nvarchar(100) COLLATE Latin1_General_100_CI_AI NULL,
       old ntext NULL, n int NULL, twice AS (n * 2))`,
    "INSERT app.note VALUES (1, N'Alpha beta', N'long alpha', 1), (2, N'alpha Beta', NULL, 2), (3, N'gamma 50%', NULL, 3), (4, NULL, NULL, 4), (5, N'Alpha beta', NULL, 5)",
    `CREATE TABLE app.enrol (student int NOT NULL, course int NOT NULL, student_name nvarchar(50) NOT NULL,
       course_title nvarchar(50) NOT NULL CONSTRAINT df_title DEFAULT (N''), grade int NULL, phone1 varchar(20) NULL, phone2 varchar(20) NULL,
       CONSTRAINT pk_enrol PRIMARY KEY (student, course))`,
    "INSERT app.enrol VALUES (1, 10, N'Ann', N'Maths', 5, '111', '112'), (1, 11, N'Ann', N'Art', 4, '111', NULL), (2, 10, N'Bob', N'Maths', 3, NULL, NULL)",
    'CREATE VIEW app.notes AS SELECT id, body FROM app.note',
    'CREATE TRIGGER app.note_touch ON app.note AFTER UPDATE AS BEGIN SET NOCOUNT ON END',
  )
})
afterAll(async () => {
  await h.close()
  await dropDatabase(DB)
})

describe('find and replace', () => {
  const data = h.engine.data
  const req = (find: string, replaceWith: string, field = 'body', regex = false) => ({
    container: table('note'),
    field: [field],
    find,
    replaceWith,
    regex,
  })

  it('matches the text as it is written, whatever the collation of the column', () =>
    h.using(async (s) => {
      expect(await data.replacePreview?.(s, req('Alpha', 'Omega'))).toEqual([
        { original: 'Alpha beta', replaced: 'Omega beta', count: 2 },
      ])
      expect(await data.replacePreview?.(s, req('%', ' percent'))).toEqual([
        { original: 'gamma 50%', replaced: 'gamma 50 percent', count: 1 },
      ])
      expect(await data.replacePreview?.(s, req('ALPHA', 'x'))).toEqual([])
      const done = await data.replaceText?.(s, req('Alpha', 'Omega'))
      expect(done?.affected).toBe(2)
      expect(done?.executed[0]?.text).toContain('UPDATE [')
      expect(
        (await adminRows(DB, 'SELECT body FROM app.note WHERE id IN (1, 2, 5) ORDER BY id')).map((r) => r[0]),
      ).toEqual(['Omega beta', 'alpha Beta', 'Omega beta'])
    }))

  it('replaces in an ntext column, and refuses a column that holds no text or is computed', () =>
    h.using(async (s) => {
      expect((await data.replaceText?.(s, req('alpha', 'omega', 'old')))?.affected).toBe(1)
      expect(
        (await adminRows(DB, 'SELECT CONVERT(nvarchar(max), old) FROM app.note WHERE id = 1'))[0]?.[0],
      ).toBe('long omega')
      expect(await failure(async () => data.replacePreview?.(s, req('1', '2', 'n')))).toMatch(
        /does not hold text/,
      )
      expect(await failure(async () => data.replacePreview?.(s, req('1', '2', 'twice')))).toMatch(
        /does not hold text|not written to/,
      )
      expect(await failure(async () => data.replacePreview?.(s, req('', 'x')))).toMatch(/Nothing to find/)
      expect(
        await failure(async () =>
          data.replacePreview?.(s, {
            ...req('a', 'x'),
            container: ref(1, ['database', DB], ['schema', 'app'], ['view', 'notes']),
          }),
        ),
      ).toMatch(/in a table/)
    }))

  it('takes a regular expression where the server has them, and says so where it has none', async () => {
    const major = await serverMajor()
    await h.using(async (s) => {
      const caps = await h.engine.capabilities(s)
      expect(caps.has('edit.findReplaceRegex')).toBe(major >= 17)
      if (major >= 17) {
        expect(await data.replacePreview?.(s, req('^(\\w+) Beta$', '\\1!', 'body', true))).toEqual([
          { original: 'alpha Beta', replaced: 'alpha!', count: 1 },
        ])
        expect((await data.replaceText?.(s, req('\\d+%', 'half', 'body', true)))?.affected).toBe(1)
        expect((await adminRows(DB, 'SELECT body FROM app.note WHERE id = 3'))[0]?.[0]).toBe('gamma half')
      } else {
        expect(await failure(async () => data.replacePreview?.(s, req('a.c', 'x', 'body', true)))).toMatch(
          /no regular expressions/,
        )
        expect(await failure(async () => data.replaceText?.(s, req('a.c', 'x', 'body', true)))).toMatch(
          /no regular expressions/,
        )
      }
    })
  })
})

describe('normalization', () => {
  const norm = h.engine.feature('normalization') as NonNullable<
    ReturnType<typeof h.engine.feature<'normalization'>>
  >
  const enrol = table('enrol')

  it('finds what a part of the key decides', () =>
    h.using(async (s) => {
      expect(await norm.primaryKey(s, enrol)).toEqual(['student', 'course'])
      expect(await norm.partialDependencies(s, enrol)).toEqual([
        { determinant: ['student'], dependents: ['student_name', 'phone1'] },
        { determinant: ['course'], dependents: ['course_title'] },
      ])
    }))

  it('moves a repeating group into a table of its own', () =>
    h.using(async (s) => {
      await norm.apply(s, {
        kind: 'move-group',
        container: enrol,
        key: ['student'],
        group: ['phone1', 'phone2'],
        target: 'phone',
        field: 'phone',
      })
      expect(
        await adminRows(DB, 'SELECT CONVERT(nvarchar(10), student), phone FROM app.phone ORDER BY 1, 2'),
      ).toEqual([
        ['1', '111'],
        ['1', '112'],
      ])
    }))

  it('splits off what a part of the key decides, with the default constraint of a column that leaves', () =>
    h.using(async (s) => {
      const ran = await norm.apply(s, {
        kind: 'split',
        container: enrol,
        key: ['course'],
        dependents: ['course_title'],
        target: 'course',
      })
      expect(ran.map((q) => q.text)).toEqual([
        'SELECT DISTINCT [course], [course_title] INTO [app].[course] FROM [app].[enrol]',
        'ALTER TABLE [app].[course] ADD PRIMARY KEY ([course])',
        'ALTER TABLE [app].[enrol] DROP CONSTRAINT [df_title]',
        'ALTER TABLE [app].[enrol] DROP COLUMN [course_title]',
      ])
      expect(await norm.primaryKey(s, table('course'))).toEqual(['course'])
      // a target that exists: nothing of the step stays
      expect(
        await failure(() =>
          norm.apply(s, {
            kind: 'split',
            container: enrol,
            key: ['student'],
            dependents: ['student_name'],
            target: 'course',
          }),
        ),
      ).not.toBeNull()
      expect((await adminRows(DB, "SELECT COL_LENGTH(N'app.enrol', N'student_name')"))[0]?.[0]).not.toBeNull()
      expect(s.conn.inTransaction).toBe(false)
    }))
})

describe('the tables a batch changes', () => {
  const changes = h.engine.feature('queryLanguage')?.changes
  const of = (text: string) =>
    h.using(async (s) =>
      ((await changes?.(text, s)) ?? []).map((c) => [
        c.container.path.map((p) => `${p.kind}:${p.name}`).join('/'),
        c.effect,
        c.operation,
      ]),
    )
  const at = (kind: string, name: string, schema = 'app') => `database:${DB}/schema:${schema}/${kind}:${name}`

  it('resolves a name the way the session would', async () => {
    expect(await of('UPDATE app.note SET n = 1 WHERE id = 0; DELETE FROM app.note WHERE id = 0')).toEqual([
      [at('table', 'note'), 'data', 'UPDATE'],
      [at('table', 'note'), 'data', 'DELETE'],
    ])
    expect(await of(`INSERT INTO [${DB}].app.notes (id) VALUES (0)`)).toEqual([
      [at('view', 'notes'), 'data', 'INSERT'],
    ])
    // a table that is not there is not attributed
    expect(await of('UPDATE app.nowhere SET a = 1')).toEqual([])
  })

  it('names a new table by where the session would make it, and a trigger by its table', async () => {
    expect(await of('CREATE TABLE fresh (a int)')).toEqual([
      [at('table', 'fresh', 'dbo'), 'structure', 'CREATE TABLE'],
    ])
    expect(await of('CREATE VIEW app.fresh_view AS SELECT 1 AS a')).toEqual([
      [at('view', 'fresh_view'), 'structure', 'CREATE VIEW'],
    ])
    expect(await of('DROP TRIGGER app.note_touch')).toEqual([
      [at('table', 'note'), 'structure', 'DROP TRIGGER'],
    ])
    expect(await of('ALTER TRIGGER app.note_touch ON app.note AFTER UPDATE AS RETURN')).toEqual([
      [at('table', 'note'), 'structure', 'ALTER TRIGGER'],
    ])
    expect(await of('EXEC app.some_procedure')).toEqual([])
  })
})
