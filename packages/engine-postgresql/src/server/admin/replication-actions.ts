/**
 * What can be done to logical replication from the replication page: publications and
 * subscriptions created, altered, enabled, disabled, refreshed and dropped, and replication slots
 * created and dropped. Each action is a form, a preview of its statements, and the run.
 *
 * The connection string of a subscription holds a password: previews, the statements returned
 * after a run and the statement log show it masked.
 */
import type { Cell, NativeQuery, PropertySpec } from '@bettermyadmin/engine-api'
import type {
  ReplicationAction,
  ReplicationActionKind,
  ReplicationActionRequest,
  ReplicationActions,
  Session,
} from '@bettermyadmin/engine-api/server'
import { quoteLiteral as lit, quoteIdent as qi } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../../descriptor/index.ts'
import { PgEngineError } from '../errors.ts'
import { pg } from '../session.ts'
import { atLeast, major } from '../version.ts'
import { REDACTED } from './role-sql.ts'
import { rethrowNeutral } from './run.ts'

const refuse = (message: string): never => {
  throw new PgEngineError('other', message)
}

type Values = Readonly<Record<string, Cell>>
const text = (v: Values, name: string): string | null => {
  const c = v[name]
  return typeof c === 'string' && c.trim() !== '' ? c : null
}
const need = (v: Values, name: string, label: string): string =>
  text(v, name) ?? refuse(`${label} is required`)
const yes = (v: Values, name: string, fallback = false): boolean =>
  v[name] === undefined || v[name] === null ? fallback : v[name] === 'true'
const given = (v: Values, name: string): boolean => v[name] !== undefined && v[name] !== null
const lines = (s: string | null): string[] =>
  (s ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')

const p = (
  type: PropertySpec['type'],
  name: string,
  label: string,
  extra: Partial<PropertySpec> = {},
): PropertySpec => ({
  name,
  label,
  type,
  ...extra,
})
const bool = (name: string, label: string, value: boolean, help?: string) =>
  p('boolean', name, label, { default: value ? 'true' : 'false', ...(help ? { help } : {}) })

/** `schema.name`, or `name` in public, as a quoted relation name. */
function relation(name: string): string {
  const parts = name.split('.').map((x) => x.trim())
  if (parts.length > 2 || parts.some((x) => x === '')) refuse(`A table is written schema.name: "${name}"`)
  return parts.map((x) => (x.startsWith('"') && x.endsWith('"') && x.length > 1 ? x : qi(x))).join('.')
}

/**
 * One table of a publication: `schema.table`, optionally `(column, …)` and `WHERE (condition)`.
 * The condition is the user's SQL, as on the SQL page.
 */
export function publicationTable(line: string): string {
  const parts = publicationTableParts(line.trim())
  if (parts.name === '') return refuse(`Not a table of a publication: "${line}"`)
  let out = `TABLE ${relation(parts.name)}`
  if (parts.columns !== undefined) {
    const columns = parts.columns.split(',').map((c) => c.trim())
    if (columns.some((c) => c === '')) refuse(`An empty column in "${line}"`)
    out += ` (${columns.map((c) => qi(c)).join(', ')})`
  }
  if (parts.condition !== undefined) out += ` WHERE ${parts.condition}`
  return out
}

const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch)

/**
 * `name`, `name (columns)`, `name WHERE (condition)` or `name (columns) WHERE (condition)`, read
 * by hand: the regex this replaces took polynomial time on a long line without that shape. The
 * condition is the first `WHERE` that has spaces around it and is followed by `(`, up to the end,
 * which is `)`; the column list is the parentheses that end what is before it, `)` excluded.
 */
function publicationTableParts(s: string): { name: string; columns?: string; condition?: string } {
  let head = s
  let condition: string | undefined
  if (s.endsWith(')')) {
    const where = /WHERE/gi
    for (let m = where.exec(s); m !== null; m = where.exec(s)) {
      const at = m.index
      if (!isSpace(s[at - 1])) continue
      let paren = at + 5
      if (!isSpace(s[paren])) continue
      while (isSpace(s[paren])) paren++
      if (s[paren] !== '(') continue
      condition = s.slice(paren)
      head = s.slice(0, at).trimEnd()
      break
    }
  }
  if (!head.endsWith(')')) return { name: head, ...(condition !== undefined ? { condition } : {}) }
  const open = head.indexOf('(', head.lastIndexOf(')', head.length - 2) + 1)
  if (open < 0) return { name: head, ...(condition !== undefined ? { condition } : {}) }
  return {
    name: head.slice(0, open).trimEnd(),
    columns: head.slice(open + 1, -1),
    ...(condition !== undefined ? { condition } : {}),
  }
}

const PUBLISH = ['insert', 'update', 'delete', 'truncate']
function publishList(value: string | null): string | null {
  if (value === null) return null
  const list = value
    .split(/[\s,]+/)
    .map((x) => x.toLowerCase())
    .filter((x) => x !== '')
  for (const x of list)
    if (!PUBLISH.includes(x))
      refuse(`A publication publishes insert, update, delete and truncate, not "${x}"`)
  return list.join(', ')
}

/** `key = value` lines of a WITH clause: keys are option names, values become literals. */
function withOptions(value: string | null): string[] {
  return lines(value).map((l) => {
    const at = l.indexOf('=')
    const key = (at < 0 ? l : l.slice(0, at)).trim().toLowerCase()
    if (!/^[a-z_]+$/.test(key)) refuse(`Not an option: "${l}"`)
    if (at < 0) return key
    const v = l.slice(at + 1).trim()
    return `${key} = ${/^(true|false|on|off|none|\d+)$/i.test(v) ? v.toLowerCase() : lit(v.replace(/^'(.*)'$/s, '$1'))}`
  })
}

/** A connection string with the value of its password masked. */
export function maskConnection(conninfo: string): string {
  return conninfo
    .replace(/(\bpassword\s*=\s*)('(?:[^'\\]|\\.)*'|[^\s]+)/gi, `$1${REDACTED}`)
    .replace(/(:\/\/[^:@/\s]+:)[^@/\s]+@/, `$1${REDACTED}@`)
}

interface Built {
  sql: string
  /** the same statement with its secret masked, when it holds one */
  shown?: string
}

const NAME = p('text', 'name', 'Name', { required: true })
const TABLES_HELP =
  'One per line: schema.table, optionally with a column list and a row filter, e.g. app.orders (id, total) WHERE (total > 0).'

function publicationActions(v15: boolean, v18: boolean): ReplicationAction[] {
  return [
    {
      id: 'create',
      label: 'Create publication',
      properties: [
        NAME,
        bool(
          'allTables',
          'All tables',
          false,
          'Every table of the database, and those created later. Needs a superuser.',
        ),
        p('textarea', 'tables', 'Tables', { help: TABLES_HELP }),
        ...(v15
          ? [p('textarea', 'schemas', 'All tables of these schemas', { help: 'One schema per line.' })]
          : []),
        p('text', 'publish', 'Publishes', { default: 'insert, update, delete, truncate' }),
        bool(
          'viaRoot',
          'Through the partition root',
          false,
          'Changes of partitions are published as changes of the partitioned table.',
        ),
        ...(v18
          ? [
              p('select', 'generatedColumns', 'Generated columns', {
                options: [
                  { value: '', label: 'Not published' },
                  { value: 'stored', label: 'Stored ones are published' },
                ],
                default: '',
              }),
            ]
          : []),
      ],
    },
    {
      id: 'alter',
      label: 'Change publication',
      properties: [
        p('textarea', 'addTables', 'Add tables', { help: TABLES_HELP }),
        p('textarea', 'dropTables', 'Remove tables', { help: 'One schema.table per line.' }),
        p('textarea', 'setTables', 'Replace the tables with', { help: TABLES_HELP }),
        ...(v15
          ? [
              p('textarea', 'addSchemas', 'Add schemas', { help: 'One per line.' }),
              p('textarea', 'dropSchemas', 'Remove schemas', { help: 'One per line.' }),
            ]
          : []),
        p('text', 'publish', 'Publishes', { help: 'insert, update, delete, truncate; empty leaves it.' }),
        p('select', 'viaRoot', 'Through the partition root', {
          options: [
            { value: '', label: 'Leave as it is' },
            { value: 'true', label: 'Yes' },
            { value: 'false', label: 'No' },
          ],
          default: '',
        }),
        p('text', 'owner', 'New owner'),
        p('text', 'rename', 'New name'),
      ],
    },
    { id: 'drop', label: 'Drop publication', destructive: true, properties: [] },
  ]
}

function subscriptionActions(): ReplicationAction[] {
  return [
    {
      id: 'create',
      label: 'Create subscription',
      properties: [
        NAME,
        p('text', 'connection', 'Connection to the publisher', {
          required: true,
          help: 'A connection string: host=… port=… dbname=… user=… password=…. It is stored on this server, readable by superusers; it is shown masked here.',
        }),
        p('textarea', 'publications', 'Publications', {
          required: true,
          help: 'One per line, as they are named on the publisher.',
        }),
        bool(
          'connect',
          'Connect to the publisher now',
          true,
          'Off: nothing is checked or created there; the subscription starts disabled and without a slot.',
        ),
        bool('enabled', 'Enabled', true),
        bool('createSlot', 'Create the replication slot on the publisher', true),
        bool('copyData', 'Copy the existing rows first', true),
        p('text', 'slotName', 'Slot name', { help: 'Default: the name of the subscription. NONE: no slot.' }),
        p('textarea', 'with', 'More options', {
          help: 'One key = value per line: streaming, two_phase, disable_on_error, origin, failover, synchronous_commit.',
        }),
      ],
    },
    { id: 'enable', label: 'Enable', properties: [] },
    { id: 'disable', label: 'Disable', properties: [] },
    {
      id: 'refresh',
      label: 'Refresh publication',
      properties: [bool('copyData', 'Copy the rows of tables that are new', true)],
    },
    {
      id: 'alter',
      label: 'Change subscription',
      properties: [
        p('text', 'connection', 'Connection to the publisher', { help: 'Empty leaves it.' }),
        p('textarea', 'publications', 'Replace the publications with', { help: 'One per line.' }),
        bool(
          'refresh',
          'Refresh after replacing the publications',
          true,
          'Must be off for a disabled subscription.',
        ),
        p('text', 'slotName', 'Slot name', { help: 'NONE detaches the slot.' }),
        p('textarea', 'with', 'Options', { help: 'One key = value per line.' }),
        p('text', 'owner', 'New owner'),
        p('text', 'rename', 'New name'),
      ],
    },
    {
      id: 'drop',
      label: 'Drop subscription',
      destructive: true,
      properties: [
        bool(
          'keepSlot',
          'Leave the slot on the publisher',
          false,
          'Needed when the publisher cannot be reached. The slot then keeps WAL there until someone drops it.',
        ),
      ],
    },
  ]
}

const SLOT_ACTIONS: ReplicationAction[] = [
  {
    id: 'create',
    label: 'Create replication slot',
    properties: [
      NAME,
      p('select', 'type', 'Type', {
        options: [
          { value: 'logical', label: 'Logical' },
          { value: 'physical', label: 'Physical' },
        ],
        default: 'logical',
      }),
      p('text', 'plugin', 'Output plugin', { default: 'pgoutput', help: 'For a logical slot.' }),
      bool('reserve', 'Reserve WAL at once', false, 'For a physical slot.'),
    ],
  },
  {
    id: 'drop',
    label: 'Drop replication slot',
    destructive: true,
    properties: [],
  },
]

function publication(req: ReplicationActionRequest, v15: boolean, v18: boolean): Built[] {
  const v = req.values
  if (req.action === 'create') {
    const name = qi(need(v, 'name', 'The name'))
    const objects = [
      ...lines(text(v, 'tables')).map(publicationTable),
      ...(v15 ? lines(text(v, 'schemas')).map((s) => `TABLES IN SCHEMA ${qi(s)}`) : []),
    ]
    const all = yes(v, 'allTables')
    if (all && objects.length > 0) refuse('A publication is for all tables or for a list, not both')
    const withList: string[] = []
    const publish = publishList(text(v, 'publish'))
    if (publish !== null && publish !== PUBLISH.join(', ')) withList.push(`publish = ${lit(publish)}`)
    if (yes(v, 'viaRoot')) withList.push('publish_via_partition_root = true')
    if (v18 && text(v, 'generatedColumns') === 'stored') withList.push('publish_generated_columns = stored')
    return [
      {
        sql: `CREATE PUBLICATION ${name}${all ? ' FOR ALL TABLES' : objects.length > 0 ? ` FOR ${objects.join(', ')}` : ''}${withList.length > 0 ? ` WITH (${withList.join(', ')})` : ''}`,
      },
    ]
  }
  const name = qi(req.name ?? refuse('The publication is not named'))
  if (req.action === 'drop') return [{ sql: `DROP PUBLICATION ${name}` }]
  if (req.action !== 'alter') return refuse(`A publication has no action "${req.action}"`)
  const out: Built[] = []
  const A = `ALTER PUBLICATION ${name}`
  const set = lines(text(v, 'setTables'))
  if (set.length > 0) {
    if (text(v, 'addTables') !== null || text(v, 'dropTables') !== null)
      refuse('The tables are replaced, or some are added and removed, not both')
    out.push({ sql: `${A} SET ${set.map(publicationTable).join(', ')}` })
  }
  const dropped = [
    ...lines(text(v, 'dropTables')).map((t) => `TABLE ${relation(t)}`),
    ...(v15 ? lines(text(v, 'dropSchemas')).map((s) => `TABLES IN SCHEMA ${qi(s)}`) : []),
  ]
  if (dropped.length > 0) out.push({ sql: `${A} DROP ${dropped.join(', ')}` })
  const added = [
    ...lines(text(v, 'addTables')).map(publicationTable),
    ...(v15 ? lines(text(v, 'addSchemas')).map((s) => `TABLES IN SCHEMA ${qi(s)}`) : []),
  ]
  if (added.length > 0) out.push({ sql: `${A} ADD ${added.join(', ')}` })
  const settings: string[] = []
  const publish = publishList(text(v, 'publish'))
  if (publish !== null) settings.push(`publish = ${lit(publish)}`)
  if (text(v, 'viaRoot') !== null) settings.push(`publish_via_partition_root = ${yes(v, 'viaRoot')}`)
  if (settings.length > 0) out.push({ sql: `${A} SET (${settings.join(', ')})` })
  const owner = text(v, 'owner')
  if (owner !== null) out.push({ sql: `${A} OWNER TO ${qi(owner)}` })
  const rename = text(v, 'rename')
  if (rename !== null) out.push({ sql: `${A} RENAME TO ${qi(rename)}` })
  if (out.length === 0) refuse('Nothing to change')
  return out
}

function subscription(req: ReplicationActionRequest): Built[] {
  const v = req.values
  const connection = (conninfo: string, sql: (c: string) => string): Built => ({
    sql: sql(lit(conninfo)),
    shown: sql(lit(maskConnection(conninfo))),
  })
  const slot = (name: string) => (name.toUpperCase() === 'NONE' ? 'NONE' : qi(name))
  if (req.action === 'create') {
    const name = qi(need(v, 'name', 'The name'))
    const publications = lines(need(v, 'publications', 'A publication')).map((x) => qi(x))
    const withList: string[] = []
    if (!yes(v, 'connect', true)) withList.push('connect = false')
    else {
      if (!yes(v, 'enabled', true)) withList.push('enabled = false')
      if (!yes(v, 'createSlot', true)) withList.push('create_slot = false')
      if (!yes(v, 'copyData', true)) withList.push('copy_data = false')
    }
    const slotName = text(v, 'slotName')
    if (slotName !== null) withList.push(`slot_name = ${slot(slotName)}`)
    withList.push(...withOptions(text(v, 'with')))
    return [
      connection(
        need(v, 'connection', 'The connection'),
        (c) =>
          `CREATE SUBSCRIPTION ${name} CONNECTION ${c} PUBLICATION ${publications.join(', ')}${withList.length > 0 ? ` WITH (${withList.join(', ')})` : ''}`,
      ),
    ]
  }
  const name = qi(req.name ?? refuse('The subscription is not named'))
  const A = `ALTER SUBSCRIPTION ${name}`
  switch (req.action) {
    case 'enable':
      return [{ sql: `${A} ENABLE` }]
    case 'disable':
      return [{ sql: `${A} DISABLE` }]
    case 'refresh':
      return [
        { sql: `${A} REFRESH PUBLICATION${yes(v, 'copyData', true) ? '' : ' WITH (copy_data = false)'}` },
      ]
    case 'drop':
      return yes(v, 'keepSlot')
        ? [
            { sql: `${A} DISABLE` },
            { sql: `${A} SET (slot_name = NONE)` },
            { sql: `DROP SUBSCRIPTION ${name}` },
          ]
        : [{ sql: `DROP SUBSCRIPTION ${name}` }]
    case 'alter': {
      const out: Built[] = []
      const conninfo = text(v, 'connection')
      if (conninfo !== null) out.push(connection(conninfo, (c) => `${A} CONNECTION ${c}`))
      const publications = lines(text(v, 'publications'))
      if (publications.length > 0)
        out.push({
          sql: `${A} SET PUBLICATION ${publications.map((x) => qi(x)).join(', ')}${given(v, 'refresh') && !yes(v, 'refresh') ? ' WITH (refresh = false)' : ''}`,
        })
      const settings = withOptions(text(v, 'with'))
      const slotName = text(v, 'slotName')
      if (slotName !== null) settings.unshift(`slot_name = ${slot(slotName)}`)
      if (settings.length > 0) out.push({ sql: `${A} SET (${settings.join(', ')})` })
      const owner = text(v, 'owner')
      if (owner !== null) out.push({ sql: `${A} OWNER TO ${qi(owner)}` })
      const rename = text(v, 'rename')
      if (rename !== null) out.push({ sql: `${A} RENAME TO ${qi(rename)}` })
      if (out.length === 0) refuse('Nothing to change')
      return out
    }
    default:
      return refuse(`A subscription has no action "${req.action}"`)
  }
}

function slotStatements(req: ReplicationActionRequest): Built[] {
  const v = req.values
  if (req.action === 'create') {
    const name = lit(need(v, 'name', 'The name'))
    return [
      {
        sql:
          (text(v, 'type') ?? 'logical') === 'physical'
            ? `SELECT pg_catalog.pg_create_physical_replication_slot(${name}, ${yes(v, 'reserve')})`
            : `SELECT pg_catalog.pg_create_logical_replication_slot(${name}, ${lit(text(v, 'plugin') ?? 'pgoutput')})`,
      },
    ]
  }
  if (req.action === 'drop')
    return [
      {
        sql: `SELECT pg_catalog.pg_drop_replication_slot(${lit(req.name ?? refuse('The slot is not named'))})`,
      },
    ]
  return refuse(`A replication slot has no action "${req.action}"`)
}

/** The statements of an action, in the order they run. */
export function replicationStatements(req: ReplicationActionRequest, versionMajor: number): Built[] {
  switch (req.kind) {
    case 'publication':
      return publication(req, versionMajor >= 15, versionMajor >= 18)
    case 'subscription':
      return subscription(req)
    case 'slot':
      return slotStatements(req)
    default:
      return refuse(`Replication has no "${req.kind}" to act on`)
  }
}

const shown = (built: Built[]): NativeQuery[] =>
  built.map((b) => ({ language: PG_SQL, text: `${b.shown ?? b.sql};` }))

export function createReplicationActions(): ReplicationActions {
  const majorOf = (s: Session): number => Math.floor(pg(s).identity.versionInt / 10000)
  return {
    actionKinds(s): ReplicationActionKind[] {
      const id = pg(s).identity
      return [
        {
          kind: 'publication',
          label: 'Publication',
          actions: publicationActions(atLeast(id, major(15)), atLeast(id, major(18))),
        },
        { kind: 'subscription', label: 'Subscription', actions: subscriptionActions() },
        { kind: 'slot', label: 'Replication slot', actions: SLOT_ACTIONS },
      ]
    },
    async previewAction(s, req) {
      return shown(replicationStatements(req, majorOf(s)))
    },
    async applyAction(s, req) {
      const session = pg(s)
      const built = replicationStatements(req, majorOf(s))
      // each statement on its own: CREATE and DROP SUBSCRIPTION may not run in a transaction block
      for (const b of built) {
        try {
          await session.q(b.sql, [], 'replication', true, b.shown)
        } catch (e) {
          rethrowNeutral(e, b.shown ?? b.sql)
        }
      }
      return shown(built)
    },
  }
}
