/**
 * ALTER TABLE: the statements that turn one table into another, column by column and property by
 * property (https://www.postgresql.org/docs/current/sql-altertable.html). Each says what it locks
 * and whether the table is written again.
 */
import type {
  Column,
  ColumnIdentity,
  ConstraintObject,
  DbObject,
  SequenceOptions,
  TableObject,
} from '@bettermyadmin/pg-ddl'
import { Phase, type PlanContext } from './context.ts'
import { alterForeignTable } from './foreign.ts'
import { diffOptions, qi, qn } from './sql.ts'

const BRIEF = 'ACCESS EXCLUSIVE lock, held for an instant'

/** Type changes PostgreSQL makes without writing the table again: the stored bytes stay valid. */
export function keepsStorage(from: string, to: string): boolean {
  const parse = (t: string) => /^([a-z ]+?)(?:\((\d+)(?:,(\d+))?\))?$/.exec(t)
  const a = parse(from)
  const b = parse(to)
  if (!a || !b) return false
  const [, an, ap, as] = a
  const [, bn, bp, bs] = b
  const grows = (x: string | undefined, y: string | undefined) =>
    y === undefined || (x !== undefined && Number(y) >= Number(x))
  if (an === 'character varying' && bn === 'text' && bp === undefined) return true
  if (an === 'text' && bn === 'character varying' && bp === undefined) return true
  if (an === 'character varying' && bn === 'character varying') return grows(ap, bp)
  if (an === 'bit varying' && bn === 'bit varying') return grows(ap, bp)
  if (an === 'numeric' && bn === 'numeric')
    return bp === undefined || (grows(ap, bp) && (as ?? '0') === (bs ?? '0'))
  return false
}

/** A default PostgreSQL stores once instead of writing it into every row (a constant, or anything not volatile). */
const looksConstant = (expr: string): boolean =>
  /^(NULL|true|false|-?\d+(\.\d+)?|'(?:[^']|'')*'(::[\w ."\[\]()]+)?|\(?-?\d+(\.\d+)?\)?(::[\w ."]+)?|now\(\)|CURRENT_TIMESTAMP|CURRENT_DATE)$/i.test(
    expr,
  )

function sequenceClauses(s: ColumnIdentity, set: boolean, from?: ColumnIdentity): string[] {
  const p = set ? 'SET ' : ''
  const out: string[] = []
  if (!from || from.start !== s.start) out.push(`${p}START WITH ${s.start}`)
  if (!from || from.increment !== s.increment) out.push(`${p}INCREMENT BY ${s.increment}`)
  if (!from || from.min !== s.min) out.push(`${p}MINVALUE ${s.min}`)
  if (!from || from.max !== s.max) out.push(`${p}MAXVALUE ${s.max}`)
  if (!from || from.cache !== s.cache) out.push(`${p}CACHE ${s.cache}`)
  if (from ? from.cycle !== s.cycle : s.cycle) out.push(`${p}${s.cycle ? 'CYCLE' : 'NO CYCLE'}`)
  return out
}

/** The new bounds leave the old start outside: the sequence has to start over at the new START. */
export const outOfBounds = (from: SequenceOptions, to: SequenceOptions): boolean =>
  from.start !== to.start && (BigInt(from.start) < BigInt(to.min) || BigInt(from.start) > BigInt(to.max))

const identityClause = (i: ColumnIdentity): string =>
  `GENERATED ${i.generation === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY (${[
    `SEQUENCE NAME ${qn(i.sequenceSchema, i.sequenceName)}`,
    ...sequenceClauses(i, false),
  ].join(' ')})`

const impliedNotNull = (t: TableObject, c: Column): string => `${t.name}_${c.name}_not_null`

function notNullClause(t: TableObject, c: Column): string {
  if (!c.notNull) return ''
  const k = c.notNullConstraint
  if (!k || (k.name === impliedNotNull(t, c) && !k.noInherit)) return ' NOT NULL'
  return ` CONSTRAINT ${qi(k.name)} NOT NULL${k.noInherit ? ' NO INHERIT' : ''}`
}

/** `s` as a regular expression that matches it literally. */
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whether a definition written by the server names a column. */
export function mentions(text: string | null, column: string): boolean {
  if (text === null) return false
  const quoted = qi(column)
  if (quoted !== column) return text.includes(quoted)
  return new RegExp(`(^|[^\\w$"])${escapeRegExp(column)}($|[^\\w$"])`).test(text)
}

const definitionOf = (o: DbObject): string | null => {
  switch (o.kind) {
    case 'view':
    case 'materializedView':
    case 'rule':
    case 'trigger':
      return o.def
    case 'policy':
      return `${o.using ?? ''} ${o.withCheck ?? ''}`
    default:
      return null
  }
}

export function alterTable(ctx: PlanContext, cur: TableObject, want: TableObject): void {
  const T = qn(want.schema, want.name)
  const A = want.relkind === 'f' ? 'ALTER FOREIGN TABLE' : 'ALTER TABLE'
  const v = ctx.version
  const low = ctx.options.lowLock ?? false
  const add = (phase: number, sql: string, safety: Parameters<PlanContext['add']>[3], note: string) =>
    ctx.add(phase, want, sql, safety, note)
  const alter = (
    action: string,
    safety: Parameters<PlanContext['add']>[3],
    note: string,
    phase: number = Phase.alter,
  ) => add(phase, `${A} ${T} ${action}`, safety, note)

  if (cur.relkind !== want.relkind) {
    ctx.refused.push(
      `${T}: a table cannot become ${want.relkind === 'p' ? 'partitioned' : want.relkind === 'f' ? 'a foreign table' : 'an ordinary table'} in place. Create the new table, copy the rows, and swap the names.`,
    )
    return
  }
  if (want.relkind === 'f') alterForeignTable(ctx, cur, want)
  if (cur.partitionKey !== want.partitionKey)
    ctx.refused.push(
      `${T}: the partition key cannot be changed (it decides where every row already is). Create a table partitioned the new way and move the rows.`,
    )
  if (cur.ofType !== want.ofType) {
    if (want.ofType === null) alter('NOT OF', 'metadata', `The table no longer follows its type. ${BRIEF}.`)
    else
      alter(
        `OF ${want.ofType}`,
        'metadata',
        `The table follows the type from now on; its columns must match already. ${BRIEF}.`,
      )
  }

  // ---- what a parent's own change brings to this table -------------------------------------------
  const parentPairs: Array<[TableObject | undefined, TableObject]> = []
  for (const p of want.parents) {
    const wp = ctx.desired.get(p.key)
    const cp = ctx.current.get(p.key)
    if (wp?.kind === 'table') parentPairs.push([cp?.kind === 'table' ? cp : undefined, wp])
  }
  const sameParents =
    cur.parents.length === want.parents.length && cur.parents.every((p, i) => p.key === want.parents[i]?.key)
  const viaParent = (
    name: string,
    same: (pc: Column | undefined, pw: Column | undefined) => boolean,
  ): boolean =>
    sameParents &&
    parentPairs.some(([cp, wp]) =>
      same(
        cp?.columns.find((c) => c.name === name),
        wp.columns.find((c) => c.name === name),
      ),
    )

  // ---- inheritance and partitions ----------------------------------------------------------------
  if (cur.isPartition || want.isPartition) {
    const was = cur.isPartition ? cur.parents[0] : undefined
    const is = want.isPartition ? want.parents[0] : undefined
    const moved = was?.key !== is?.key || cur.partitionBound !== want.partitionBound
    if (was && moved) {
      const parent = ctx.current.get(was.key)
      const name = parent ? qn(parent.schema, parent.name) : qn(was.schema, was.name)
      if (ctx.options.concurrently && ctx.options.versionNum < 190000)
        ctx.warnings.push(
          `${T}: before PostgreSQL 19, DETACH PARTITION … CONCURRENTLY leaves a CHECK constraint on the table that repeats the partition bound. Drop it afterwards if it is not wanted.`,
        )
      if (ctx.options.concurrently)
        add(
          Phase.alter,
          `ALTER TABLE ${name} DETACH PARTITION ${T} CONCURRENTLY`,
          ['non-transactional', 'metadata'],
          'The partition becomes a table of its own. Done in two transactions, so that the partitioned table is only locked SHARE UPDATE EXCLUSIVE; it waits for the queries that still see the partition.',
        )
      else
        add(
          Phase.alter,
          `ALTER TABLE ${name} DETACH PARTITION ${T}`,
          'metadata',
          `The partition becomes a table of its own, rows included. ${BRIEF} on the partitioned table.`,
        )
    }
    if (is && moved)
      add(
        Phase.post,
        `ALTER TABLE ${qn(is.schema, is.name)} ATTACH PARTITION ${T} ${want.partitionBound ?? 'DEFAULT'}`,
        'long-lock',
        'Every row is checked against the partition bound while the table is locked ACCESS EXCLUSIVE, unless a valid CHECK constraint already says the same. The partitioned table is locked SHARE UPDATE EXCLUSIVE only.',
      )
  } else {
    for (const p of cur.parents)
      if (!want.parents.some((w) => w.key === p.key)) {
        const parent = ctx.current.get(p.key)
        alter(
          `NO INHERIT ${parent ? qn(parent.schema, parent.name) : qn(p.schema, p.name)}`,
          'metadata',
          `The table keeps its columns and rows and stops being a child. ${BRIEF}.`,
        )
      }
    for (const p of want.parents)
      if (!cur.parents.some((c) => c.key === p.key))
        alter(
          `INHERIT ${qn(p.schema, p.name)}`,
          'metadata',
          `The table must already have the parent's columns and CHECK constraints. ${BRIEF}; SHARE UPDATE EXCLUSIVE on the parent.`,
          Phase.post,
        )
  }

  // ---- CHECK constraints that go ----------------------------------------------------------------
  const curChecks = cur.checks.filter((k) => k.local)
  const wantChecks = want.checks.filter((k) => k.local)
  const goneChecks = curChecks.filter((k) => !wantChecks.some((w) => w.name === k.name && w.def === k.def))
  const newChecks = wantChecks.filter((k) => !curChecks.some((c) => c.name === k.name && c.def === k.def))
  for (const k of [...goneChecks]) {
    const renamed = newChecks.find((w) => w.def === k.def && !curChecks.some((c) => c.name === w.name))
    if (renamed && !wantChecks.some((w) => w.name === k.name)) {
      alter(
        `RENAME CONSTRAINT ${qi(k.name)} TO ${qi(renamed.name)}`,
        'metadata',
        `Only the name changes. ${BRIEF}.`,
        Phase.rename,
      )
      newChecks.splice(newChecks.indexOf(renamed), 1)
    } else
      alter(`DROP CONSTRAINT ${qi(k.name)}`, 'metadata', `Rows are no longer checked against it. ${BRIEF}.`)
  }

  // ---- columns -----------------------------------------------------------------------------------
  const curByName = new Map(cur.columns.map((c) => [c.name, c]))
  const wantByName = new Map(want.columns.map((c) => [c.name, c]))
  const blockers = ctx.dependents(cur.key)
  /** What is defined in terms of the column has to step aside while the column changes. */
  const moveAside = (column: string, why: string) => {
    for (const o of blockers)
      if (mentions(definitionOf(o), column)) ctx.recreate.set(o.key, `${T}.${qi(column)} ${why}`)
  }

  const dropped: string[] = []
  for (const c of cur.columns) {
    if (wantByName.has(c.name)) continue
    dropped.push(c.name)
    if (!c.local || cur.isPartition) continue
    moveAside(c.name, 'is dropped')
    alter(
      `DROP COLUMN ${qi(c.name)}`,
      'destructive',
      `The column's values are gone, with the indexes and constraints that use it. The table is not written again: the space comes back as rows are updated. ${BRIEF}.`,
    )
  }

  const added: string[] = []
  for (const w of want.columns) {
    const c = curByName.get(w.name)
    if (c) continue
    added.push(w.name)
    if (!w.local || want.isPartition) continue
    let line = `${qi(w.name)} ${w.type}`
    if (w.collation) line += ` COLLATE ${w.collation}`
    if (w.compression) line += ` COMPRESSION ${w.compression}`
    let rewrite = false
    if (w.generated !== '' && w.defaultExpr !== null) {
      line += ` GENERATED ALWAYS AS (${w.defaultExpr}) ${w.generated === 's' ? 'STORED' : 'VIRTUAL'}`
      rewrite = w.generated === 's'
    } else if (w.defaultExpr !== null) {
      line += ` DEFAULT ${w.defaultExpr}`
      rewrite = !looksConstant(w.defaultExpr)
    }
    if (w.identity) {
      line += ` ${identityClause(w.identity)}`
      rewrite = true
    }
    line += notNullClause(want, w)
    alter(
      `ADD COLUMN ${line}`,
      rewrite ? ['rewrite', 'long-lock'] : 'metadata',
      rewrite
        ? 'Every row gets a value of its own, so the table is written again under an ACCESS EXCLUSIVE lock (a default that is not volatile would avoid that).'
        : `No row is written: a missing value reads as the default. ${BRIEF}.${w.notNull && w.defaultExpr === null && !w.identity ? ' It fails when the table has rows, as they would hold NULL.' : ''}`,
    )
    columnExtras(null, w)
  }

  const expected = [...cur.columns.map((c) => c.name).filter((n) => !dropped.includes(n)), ...added]
  if (expected.some((n, i) => want.columns[i]?.name !== n))
    ctx.warnings.push(
      `${T}: PostgreSQL has no statement that moves a column. Columns stay in the order they were added (${expected.map(qi).join(', ')}); another order needs a new table, or a view over this one.`,
    )

  function columnExtras(c: Column | null, w: Column) {
    const col = `ALTER COLUMN ${qi(w.name)}`
    if ((c?.storage ?? null) !== w.storage) {
      if (w.storage !== null)
        alter(
          `${col} SET STORAGE ${w.storage}`,
          'metadata',
          `Applies to values stored from now on. ${BRIEF}.`,
        )
      else if (v.atLeast(16))
        alter(`${col} SET STORAGE DEFAULT`, 'metadata', `Back to what the type stores by default. ${BRIEF}.`)
      else
        ctx.warnings.push(
          `${T}.${qi(w.name)}: before PostgreSQL 16 the storage mode has to be named to set it back.`,
        )
    }
    if (c && (c.compression ?? null) !== w.compression)
      alter(
        `${col} SET COMPRESSION ${w.compression ?? 'default'}`,
        'metadata',
        `Applies to values stored from now on; existing ones keep their compression. ${BRIEF}.`,
      )
    if ((c?.statistics ?? null) !== w.statistics)
      alter(
        `${col} SET STATISTICS ${w.statistics ?? (v.atLeast(17) ? 'DEFAULT' : '-1')}`,
        'metadata',
        'Used by the next ANALYZE. SHARE UPDATE EXCLUSIVE lock.',
      )
    const o = diffOptions(c?.options ?? [], w.options)
    if (o.set.length > 0)
      alter(
        `${col} SET (${o.set.join(', ')})`,
        'metadata',
        'Planner settings of the column. SHARE UPDATE EXCLUSIVE lock.',
      )
    if (o.reset.length > 0)
      alter(
        `${col} RESET (${o.reset.join(', ')})`,
        'metadata',
        'Planner settings of the column. SHARE UPDATE EXCLUSIVE lock.',
      )
  }

  for (const w of want.columns) {
    const c = curByName.get(w.name)
    if (!c) continue
    const col = `ALTER COLUMN ${qi(w.name)}`
    const inherited = w.inherited && (!w.local || want.isPartition)
    const typeChanged = c.type !== w.type || (c.collation ?? null) !== (w.collation ?? null)
    const fromParent = <K extends keyof Column>(field: K) =>
      inherited &&
      viaParent(
        w.name,
        (pc, pw) => pc !== undefined && pw !== undefined && pc[field] === c[field] && pw[field] === w[field],
      )

    if (c.identity && !w.identity && !want.isPartition)
      alter(
        `${col} DROP IDENTITY`,
        'metadata',
        `The column keeps its values; its sequence is dropped. ${BRIEF}.`,
      )

    let defaultDropped = false
    if (c.generated !== w.generated) {
      if (c.generated === 's' && w.generated === '')
        alter(
          `${col} DROP EXPRESSION`,
          'metadata',
          `The column keeps the values it has and becomes an ordinary one. ${BRIEF}.`,
        )
      else {
        ctx.refused.push(
          `${T}.${qi(w.name)}: ${w.generated === '' ? 'a virtual generated column cannot become an ordinary one' : 'an existing column cannot become a generated one'}. Drop the column and add it again; it then comes last.`,
        )
        continue
      }
    } else if (w.generated !== '' && c.defaultExpr !== w.defaultExpr && !fromParent('defaultExpr')) {
      if (v.atLeast(17))
        alter(
          `${col} SET EXPRESSION AS (${w.defaultExpr})`,
          w.generated === 's' ? ['rewrite', 'long-lock'] : 'metadata',
          w.generated === 's'
            ? 'Every row is computed again: the table is written again under an ACCESS EXCLUSIVE lock.'
            : `A virtual column is computed when read. ${BRIEF}.`,
        )
      else
        ctx.refused.push(
          `${T}.${qi(w.name)}: before PostgreSQL 17 the expression of a generated column cannot be changed. Drop the column and add it again; it then comes last.`,
        )
    }

    if (
      c.generated === '' &&
      c.defaultExpr !== null &&
      (w.defaultExpr === null || w.generated !== '' || w.identity !== null || (typeChanged && !inherited)) &&
      !(c.defaultExpr !== w.defaultExpr && fromParent('defaultExpr'))
    ) {
      defaultDropped = true
      alter(`${col} DROP DEFAULT`, 'metadata', `Rows that exist keep their values. ${BRIEF}.`)
    }

    if (typeChanged && !inherited) {
      moveAside(w.name, 'changes its type')
      const using = ctx.options.using?.[`${cur.key}.${w.name}`]
      const kept = c.collation === w.collation && using === undefined && keepsStorage(c.type, w.type)
      alter(
        `${col} TYPE ${w.type}${w.collation ? ` COLLATE ${w.collation}` : ''}${using !== undefined ? ` USING ${using}` : ''}`,
        kept ? 'metadata' : ['rewrite', 'long-lock'],
        kept
          ? `The stored values are valid as they are: nothing is written. ${BRIEF}.`
          : `Every row is converted${using !== undefined ? ' with the USING expression' : ' with the cast between the types'}: the table and the indexes on the column are written again under an ACCESS EXCLUSIVE lock. A value that cannot be converted fails the statement and nothing changes.`,
      )
    }

    if (
      w.generated === '' &&
      w.defaultExpr !== null &&
      w.identity === null &&
      (defaultDropped || c.defaultExpr !== w.defaultExpr || c.generated !== '') &&
      !(!defaultDropped && fromParent('defaultExpr'))
    )
      alter(`${col} SET DEFAULT ${w.defaultExpr}`, 'metadata', `For rows inserted from now on. ${BRIEF}.`)

    // ---- NOT NULL ----
    if (!c.notNull && w.notNull && !fromParent('notNull')) {
      const k = w.notNullConstraint
      const name = k?.name ?? impliedNotNull(want, w)
      const pending = [...ctx.current.values()].find(
        (o): o is ConstraintObject =>
          o.kind === 'constraint' && o.variety === 'n' && o.tableKey === cur.key && mentions(o.def, w.name),
      )
      if (pending) {
        ctx.consumed.add(pending.key)
        alter(
          `VALIDATE CONSTRAINT ${qi(pending.name)}`,
          'scan',
          'The rows are read once to make sure none holds NULL; reads and writes go on (SHARE UPDATE EXCLUSIVE lock).',
        )
        if (pending.name !== name)
          alter(
            `RENAME CONSTRAINT ${qi(pending.name)} TO ${qi(name)}`,
            'metadata',
            `Only the name changes. ${BRIEF}.`,
          )
      } else if (low && v.atLeast(18)) {
        alter(
          `ADD CONSTRAINT ${qi(name)} NOT NULL ${qi(w.name)}${k?.noInherit ? ' NO INHERIT' : ''} NOT VALID`,
          'metadata',
          `New and updated rows are checked from now on; the rows that exist are not read yet. ${BRIEF}.`,
        )
        alter(
          `VALIDATE CONSTRAINT ${qi(name)}`,
          'scan',
          'The rows are read once to make sure none holds NULL; reads and writes go on (SHARE UPDATE EXCLUSIVE lock).',
        )
      } else if (low) {
        const tmp = `${want.name}_${w.name}_not_null_check`.slice(0, 63)
        alter(
          `ADD CONSTRAINT ${qi(tmp)} CHECK (${qi(w.name)} IS NOT NULL) NOT VALID`,
          'metadata',
          `A CHECK that says the same as NOT NULL, for new and updated rows only. ${BRIEF}.`,
        )
        alter(
          `VALIDATE CONSTRAINT ${qi(tmp)}`,
          'scan',
          'The rows are read once to make sure none holds NULL; reads and writes go on (SHARE UPDATE EXCLUSIVE lock).',
        )
        alter(
          `${col} SET NOT NULL`,
          'metadata',
          `The validated CHECK proves there is no NULL, so the table is not read again. ${BRIEF}.`,
        )
        alter(`DROP CONSTRAINT ${qi(tmp)}`, 'metadata', `The CHECK has done its work. ${BRIEF}.`)
      } else if (v.atLeast(18) && k && (k.name !== impliedNotNull(want, w) || k.noInherit))
        alter(
          `ADD CONSTRAINT ${qi(k.name)} NOT NULL ${qi(w.name)}${k.noInherit ? ' NO INHERIT' : ''}`,
          'long-lock',
          'Every row is read to make sure none holds NULL, under an ACCESS EXCLUSIVE lock: nothing else can use the table meanwhile.',
        )
      else
        alter(
          `${col} SET NOT NULL`,
          'long-lock',
          'Every row is read to make sure none holds NULL, under an ACCESS EXCLUSIVE lock: nothing else can use the table meanwhile. It fails when a NULL is found.',
        )
    } else if (c.notNull && !w.notNull && !fromParent('notNull')) {
      alter(`${col} DROP NOT NULL`, 'metadata', `NULL is accepted from now on. ${BRIEF}.`)
    } else if (c.notNull && w.notNull && c.notNullConstraint && w.notNullConstraint && !inherited) {
      const a = c.notNullConstraint
      const b = w.notNullConstraint
      if (a.name !== b.name)
        alter(
          `RENAME CONSTRAINT ${qi(a.name)} TO ${qi(b.name)}`,
          'metadata',
          `Only the name changes. ${BRIEF}.`,
        )
      if (a.noInherit !== b.noInherit)
        alter(
          `ALTER CONSTRAINT ${qi(b.name)} ${b.noInherit ? 'NO INHERIT' : 'INHERIT'}`,
          b.noInherit ? 'metadata' : 'long-lock',
          b.noInherit
            ? `Children are no longer held to it. ${BRIEF}.`
            : 'The children get the constraint too, and their rows are read to make sure none holds NULL.',
        )
    }

    // ---- identity ----
    if (w.identity && !want.isPartition) {
      if (!c.identity) {
        // a serial column's sequence usually has the name the identity sequence is to get
        const inTheWay = [...ctx.current.values()].find(
          (o) =>
            o.kind === 'sequence' &&
            o.schema === w.identity?.sequenceSchema &&
            o.name === w.identity.sequenceName &&
            !ctx.desired.has(o.key),
        )
        if (inTheWay) {
          ctx.consumed.add(inTheWay.key)
          add(
            Phase.alter,
            `DROP SEQUENCE ${qn(inTheWay.schema, inTheWay.name)}`,
            'destructive',
            'The sequence the column drew from makes room for the identity sequence of the same name; its current value is not carried over.',
          )
        }
        alter(
          `${col} ADD ${identityClause(w.identity)}`,
          'metadata',
          `Rows that exist keep their values; the sequence starts at ${w.identity.start}, so set it past the highest value in use. ${BRIEF}.`,
        )
      } else {
        const parts: string[] = []
        if (c.identity.generation !== w.identity.generation)
          parts.push(`SET GENERATED ${w.identity.generation === 'a' ? 'ALWAYS' : 'BY DEFAULT'}`)
        parts.push(...sequenceClauses(w.identity, true, c.identity))
        if (outOfBounds(c.identity, w.identity)) parts.push('RESTART')
        if (parts.length > 0)
          alter(
            `${col} ${parts.join(' ')}`,
            'metadata',
            `How values are made from now on; a new START only matters at the next RESTART. ${BRIEF}.`,
          )
        if (c.identity.sequenceName !== w.identity.sequenceName)
          add(
            Phase.alter,
            `ALTER SEQUENCE ${qn(w.identity.sequenceSchema, c.identity.sequenceName)} RENAME TO ${qi(w.identity.sequenceName)}`,
            'metadata',
            `Only the name of the identity column's sequence changes. ${BRIEF}.`,
          )
      }
    }
    columnExtras(c, w)
  }

  // ---- CHECK constraints that come ---------------------------------------------------------------
  for (const k of newChecks) {
    const pending = [...ctx.current.values()].find(
      (o): o is ConstraintObject =>
        o.kind === 'constraint' && o.variety === 'c' && o.tableKey === cur.key && o.name === k.name,
    )
    if (pending && pending.def === `${k.def} NOT VALID`) {
      ctx.consumed.add(pending.key)
      alter(
        `VALIDATE CONSTRAINT ${qi(k.name)}`,
        'scan',
        'The rows are read once to make sure all pass; reads and writes go on (SHARE UPDATE EXCLUSIVE lock).',
      )
    } else if (low) {
      alter(
        `ADD CONSTRAINT ${qi(k.name)} ${k.def} NOT VALID`,
        'metadata',
        `New and updated rows are checked from now on; the rows that exist are not read yet. ${BRIEF}.`,
      )
      alter(
        `VALIDATE CONSTRAINT ${qi(k.name)}`,
        'scan',
        'The rows are read once to make sure all pass; reads and writes go on (SHARE UPDATE EXCLUSIVE lock).',
      )
    } else
      alter(
        `ADD CONSTRAINT ${qi(k.name)} ${k.def}`,
        'long-lock',
        'Every row is checked under an ACCESS EXCLUSIVE lock: nothing else can use the table meanwhile. It fails when a row does not pass.',
      )
  }

  // ---- the table itself --------------------------------------------------------------------------
  if (cur.unlogged !== want.unlogged)
    alter(
      want.unlogged ? 'SET UNLOGGED' : 'SET LOGGED',
      ['rewrite', 'long-lock'],
      want.unlogged
        ? 'The table is written again under an ACCESS EXCLUSIVE lock. An unlogged table is emptied after a crash and is not replicated.'
        : 'The table is written again, into the write-ahead log too, under an ACCESS EXCLUSIVE lock.',
    )
  if (cur.accessMethod !== want.accessMethod && want.accessMethod !== null && want.relkind === 'r')
    alter(
      `SET ACCESS METHOD ${qi(want.accessMethod)}`,
      ['rewrite', 'long-lock'],
      'The table is written again in the other storage format under an ACCESS EXCLUSIVE lock.',
    )
  const o = diffOptions(cur.options, want.options)
  const toast = diffOptions(cur.toastOptions, want.toastOptions, 'toast.')
  const set = [...o.set, ...toast.set]
  const reset = [...o.reset, ...toast.reset]
  if (set.length > 0)
    alter(
      `SET (${set.join(', ')})`,
      'metadata',
      'Storage parameters apply to pages written from now on (fillfactor) or to the next vacuum. SHARE UPDATE EXCLUSIVE lock for most of them.',
    )
  if (reset.length > 0)
    alter(
      `RESET (${reset.join(', ')})`,
      'metadata',
      'Back to the defaults. SHARE UPDATE EXCLUSIVE lock for most of them.',
    )
  if (cur.rowSecurity !== want.rowSecurity)
    alter(
      `${want.rowSecurity ? 'ENABLE' : 'DISABLE'} ROW LEVEL SECURITY`,
      'metadata',
      want.rowSecurity
        ? `From now on only the rows a policy allows are visible to roles other than the owner; with no policy, none. ${BRIEF}.`
        : `The policies stay but are no longer applied. ${BRIEF}.`,
    )
  if (cur.forceRowSecurity !== want.forceRowSecurity)
    alter(
      `${want.forceRowSecurity ? 'FORCE' : 'NO FORCE'} ROW LEVEL SECURITY`,
      'metadata',
      want.forceRowSecurity
        ? `The policies apply to the table's owner too. ${BRIEF}.`
        : `The owner sees every row again. ${BRIEF}.`,
    )
  if (cur.replicaIdentity !== want.replicaIdentity && want.replicaIdentity !== 'i')
    alter(
      `REPLICA IDENTITY ${{ d: 'DEFAULT', n: 'NOTHING', f: 'FULL' }[want.replicaIdentity]}`,
      'metadata',
      `What logical replication records of a changed row. ${BRIEF}.`,
      Phase.post,
    )
}
