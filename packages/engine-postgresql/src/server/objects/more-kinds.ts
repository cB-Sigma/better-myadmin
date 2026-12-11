/**
 * Foreign data (wrappers, servers, user mappings, foreign tables) as kinds with a form, and the
 * kinds PostgreSQL has that are read, scripted and dropped here but have no form: collations,
 * casts, languages, operators with their classes and families, aggregates, the parts of text
 * search, extended statistics, access methods, conversions, transforms and publications.
 *
 * An option that holds a secret (a password in a user mapping) is never sent to the browser: it is
 * read as a mask, and a mask that comes back keeps the value the server has.
 */
import type { Cell } from '@bettermyadmin/engine-api'
import type {
  DbObject,
  ForeignDataWrapperObject,
  ServerObject,
  TableObject,
  UserMappingObject,
} from '@bettermyadmin/pg-ddl'
import { quoteIdent as qi } from '@bettermyadmin/pg-sql'
import { PgEngineError } from '../errors.ts'
import { type Kind, type Values, kindParts } from './kinds.ts'

const { p, text, need, flag, lines, NAME, OWNER, COMMENT, CASCADE, own, withComment, fresh, wanted, table } =
  kindParts

const refuse = (message: string): never => {
  throw new PgEngineError('other', message)
}

// ── secrets in options ─────────────────────────────────────────────────────────────────────────

export const SECRET_MASK = '********'
const SECRET_KEY = /pass(word|wd|phrase)?$|secret|token|credential|private_?key|sslkey$|api_?key/i
export const isSecretOption = (key: string): boolean => SECRET_KEY.test(key)

const keyOf = (option: string): string => {
  const at = option.indexOf('=')
  return at < 0 ? option : option.slice(0, at)
}

/** Options as the form shows them: one `key=value` per line, secrets masked. */
export function shownOptions(options: string[]): Cell {
  if (options.length === 0) return null
  return options.map((o) => (isSecretOption(keyOf(o)) ? `${keyOf(o)}=${SECRET_MASK}` : o)).join('\n')
}

/** Options as the form sent them, with every mask replaced by the value the object has. */
export function givenOptions(value: string | null, current: string[]): string[] {
  const out: string[] = []
  for (const line of (value ?? '').split('\n')) {
    const l = line.trim()
    if (l === '') continue
    const at = l.indexOf('=')
    if (at <= 0) refuse(`An option is written key=value: "${l}"`)
    const key = l.slice(0, at).trim()
    const v = l.slice(at + 1)
    if (out.some((o) => keyOf(o) === key)) refuse(`The option "${key}" is given twice`)
    if (v === SECRET_MASK) {
      const kept = current.find((o) => keyOf(o) === key)
      if (kept === undefined) refuse(`The option "${key}" is masked but has no value to keep`)
      else out.push(kept)
    } else out.push(`${key}=${v}`)
  }
  return out
}

const OPTION_VALUE = /((?:"(?:[^"]|"")*"|[a-z_][a-z0-9_$]*))\s+(E?'(?:[^']|'')*')/gi
const WITH_OPTIONS =
  /^\s*(?:CREATE|ALTER)\s+(?:USER MAPPING|SERVER|FOREIGN DATA WRAPPER|FOREIGN TABLE)\b[\s\S]*?\bOPTIONS\s*\(/i

/** A statement about foreign data with the values of its secret options masked. */
export function maskSecrets(sql: string): string {
  if (!WITH_OPTIONS.test(sql)) return sql
  const at = sql.search(/\bOPTIONS\s*\(/i)
  return (
    sql.slice(0, at) +
    sql.slice(at).replace(OPTION_VALUE, (m, key: string, _v: string) => {
      const name = key.startsWith('"') ? key.slice(1, -1).replace(/""/g, '"') : key
      return isSecretOption(name) ? `${key} '${SECRET_MASK}'` : m
    })
  )
}
export const holdsSecret = (sql: string): boolean => maskSecrets(sql) !== sql

const OPTIONS = (help: string) => p('textarea', 'options', 'Options', { help })
const comment = (o: DbObject): Cell => own(o)?.text ?? null

// ── foreign data ───────────────────────────────────────────────────────────────────────────────

const wrapper: Kind = {
  spec: {
    kind: 'foreign-data-wrapper',
    label: 'Foreign data wrapper',
    parentKinds: ['database'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      OWNER,
      p('text', 'handler', 'Handler', {
        help: 'The function foreign tables are read through (schema.name). Without one the wrapper only holds options.',
      }),
      p('text', 'validator', 'Validator', { help: 'The function that checks options (schema.name).' }),
      OPTIONS('One key=value per line.'),
      COMMENT,
    ],
    dropOptions: CASCADE,
  },
  is: (o) => o.kind === 'foreignDataWrapper',
  refName: (o) => o.name,
  read(o) {
    const w = o as ForeignDataWrapperObject
    return {
      name: w.name,
      owner: w.owner ?? null,
      handler: w.handler,
      validator: w.validator,
      options: shownOptions(w.options),
      comment: comment(o),
    }
  },
  write(base, v, a) {
    const cur = base as ForeignDataWrapperObject | null
    const name = need(v, 'name', 'The name')
    const o: ForeignDataWrapperObject = {
      ...(cur ?? { ...fresh(a, 'foreignDataWrapper'), kind: 'foreignDataWrapper' }),
      schema: null,
      name,
      owner: text(v, 'owner') ?? cur?.owner ?? null,
      handler: text(v, 'handler'),
      validator: text(v, 'validator'),
      options: givenOptions(text(v, 'options'), cur?.options ?? []),
    }
    o.comments = withComment(o, 'foreign-data wrapper', qi(name), text(v, 'comment'))
    return wanted(o)
  },
}

const server: Kind = {
  spec: {
    kind: 'foreign-server',
    label: 'Foreign server',
    parentKinds: ['database'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      OWNER,
      p('text', 'wrapper', 'Foreign data wrapper', {
        required: true,
        on: ['create'],
        help: 'postgres_fdw, file_fdw or another wrapper of this database. It cannot be changed later.',
      }),
      p('text', 'type', 'Type', { on: ['create'], help: 'Free text some wrappers read.' }),
      p('text', 'version', 'Version', { help: 'Free text some wrappers read.' }),
      OPTIONS('One key=value per line; for postgres_fdw: host, port, dbname, fetch_size and others.'),
      COMMENT,
    ],
    dropOptions: CASCADE,
  },
  is: (o) => o.kind === 'server',
  refName: (o) => o.name,
  read(o) {
    const s = o as ServerObject
    return {
      name: s.name,
      owner: s.owner ?? null,
      wrapper: s.wrapper,
      type: s.type,
      version: s.version,
      options: shownOptions(s.options),
      comment: comment(o),
    }
  },
  write(base, v, a) {
    const cur = base as ServerObject | null
    const name = need(v, 'name', 'The name')
    const o: ServerObject = {
      ...(cur ?? { ...fresh(a, 'server'), kind: 'server' }),
      schema: null,
      name,
      owner: text(v, 'owner') ?? cur?.owner ?? null,
      wrapper: text(v, 'wrapper') ?? cur?.wrapper ?? need(v, 'wrapper', 'The foreign data wrapper'),
      type: cur ? (text(v, 'type') ?? cur.type) : text(v, 'type'),
      version: text(v, 'version'),
      options: givenOptions(text(v, 'options'), cur?.options ?? []),
    }
    o.comments = withComment(o, 'server', qi(name), text(v, 'comment'))
    return wanted(o)
  },
}

const mappingName = (user: string | null, serverName: string) => `${user ?? 'PUBLIC'}@${serverName}`

const mapping: Kind = {
  spec: {
    kind: 'user-mapping',
    label: 'User mapping',
    parentKinds: ['database'],
    actions: ['create', 'alter', 'drop'],
    properties: [
      p('text', 'name', 'Name', {
        on: [],
        help: 'role@server, or PUBLIC@server: how a mapping is addressed. Made of the two fields below.',
      }),
      p('text', 'user', 'Role', {
        on: ['create'],
        help: 'The local role the mapping is for. Empty: PUBLIC, every role without a mapping of its own.',
      }),
      p('text', 'server', 'Foreign server', { required: true, on: ['create'] }),
      OPTIONS(
        'One key=value per line; for postgres_fdw: user and password. A password is shown masked; leave the mask to keep it.',
      ),
    ],
  },
  is: (o) => o.kind === 'userMapping',
  refName: (o) => o.name,
  read(o) {
    const m = o as UserMappingObject
    return { name: m.name, user: m.user, server: m.server, options: shownOptions(m.options) }
  },
  write(base, v, a) {
    const cur = base as UserMappingObject | null
    const at = a.name.lastIndexOf('@')
    const user = cur
      ? cur.user
      : (text(v, 'user') ?? (at > 0 && a.name.slice(0, at) !== 'PUBLIC' ? a.name.slice(0, at) : null))
    const serverName =
      cur?.server ??
      text(v, 'server') ??
      (at > 0 ? a.name.slice(at + 1) : need(v, 'server', 'The foreign server'))
    if (!cur && mappingName(user, serverName) !== a.name)
      refuse(`A user mapping is addressed as role@server: "${mappingName(user, serverName)}"`)
    const o: UserMappingObject = {
      ...(cur ?? { ...fresh(a, 'userMapping'), kind: 'userMapping' }),
      schema: null,
      name: mappingName(user, serverName),
      user,
      server: serverName,
      options: givenOptions(text(v, 'options'), cur?.options ?? []),
    }
    return wanted(o)
  },
}

const FOREIGN_ONLY = new Set([
  'unlogged',
  'partitionBy',
  'accessMethod',
  'options',
  'rowSecurity',
  'forceRowSecurity',
  'replicaIdentity',
  '_lowLock',
  '_concurrently',
])

const foreignTable: Kind = {
  spec: {
    kind: 'foreign-table',
    label: 'Foreign table',
    parentKinds: ['schema'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      ...table.spec.properties.filter((x) => !FOREIGN_ONLY.has(x.name)),
      p('text', 'server', 'Foreign server', { required: true, on: ['create'] }),
      p('textarea', 'foreignOptions', 'Options', {
        help: 'One key=value per line; for postgres_fdw: schema_name, table_name. They say where the rows are.',
      }),
    ],
    dropOptions: CASCADE,
  },
  is: (o) => o.kind === 'table' && o.relkind === 'f',
  refName: (o) => o.name,
  read(o, all) {
    const t = o as TableObject
    const values = table.read(t, all)
    for (const name of FOREIGN_ONLY) delete values[name]
    return { ...values, server: t.server, foreignOptions: shownOptions(t.foreignOptions) }
  },
  write(base, v, a, versionNum) {
    const cur = base as TableObject | null
    const rest: Record<string, Cell> = {}
    for (const [k, value] of Object.entries(v)) if (k !== 'server' && k !== 'foreignOptions') rest[k] = value
    const w = table.write(cur, rest as Values, a, versionNum)
    const t = w.object as TableObject
    t.relkind = 'f'
    t.unlogged = false
    t.options = []
    t.rowSecurity = false
    t.forceRowSecurity = false
    t.replicaIdentity = cur?.replicaIdentity ?? 'd'
    t.server = cur?.server ?? need(v, 'server', 'The foreign server')
    if (cur && text(v, 'server') !== null && text(v, 'server') !== cur.server)
      refuse('A foreign table cannot move to another server: drop it and create it there')
    t.foreignOptions = givenOptions(text(v, 'foreignOptions'), cur?.foreignOptions ?? [])
    for (const c of t.columns) if (c.identity) refuse('A foreign table has no identity columns')
    if (!cur)
      t.comments = t.comments.map((c) =>
        c.type === 'table'
          ? { ...c, type: 'foreign table' }
          : c.type === 'table column'
            ? { ...c, type: 'foreign table column' }
            : c,
      )
    return w
  },
}

// ── kinds that are read, scripted and dropped ──────────────────────────────────────────────────

type Reader = (o: DbObject) => Record<string, Cell>

/** A kind without a form: its properties describe what is read; a change other than a drop is refused. */
function readOnly(
  kind: string,
  label: string,
  model: DbObject['kind'],
  parent: 'database' | 'schema',
  fields: Array<[name: string, label: string]>,
  read: Reader,
  options: { refName?: (o: DbObject) => string; is?: (o: DbObject) => boolean } = {},
): Kind {
  return {
    spec: {
      kind,
      label,
      parentKinds: [parent],
      actions: ['drop'],
      properties: [
        NAME,
        ...(parent === 'schema' ? [p('text', 'schema', 'Schema')] : []),
        p('text', 'owner', 'Owner'),
        ...fields.map(([name, l]) => p('text', name, l)),
        p('textarea', 'comment', 'Comment'),
      ],
      dropOptions: CASCADE,
    },
    is: options.is ?? ((o) => o.kind === model),
    refName: options.refName ?? ((o) => o.name),
    read: (o) => ({
      name: (options.refName ?? ((x: DbObject) => x.name))(o),
      ...(parent === 'schema' ? { schema: o.schema } : {}),
      owner: o.owner ?? null,
      ...read(o),
      comment: comment(o),
    }),
    write: () =>
      refuse(
        `A ${label.toLowerCase()} has no form here: write its statement on the SQL page (its definition shows the one that made it)`,
      ),
  }
}

const as = <K extends DbObject['kind']>(o: DbObject, _k: K) => o as Extract<DbObject, { kind: K }>
const list = (items: string[]): Cell => (items.length > 0 ? items.join('\n') : null)

const PROVIDER = { c: 'libc', i: 'icu', b: 'builtin', d: 'database default' } as const
const CAST_CONTEXT = { e: 'explicit', a: 'assignment', i: 'implicit' } as const
const CAST_METHOD = { f: 'function', i: 'input/output conversion', b: 'binary coercible' } as const

const minor: Kind[] = [
  readOnly(
    'collation',
    'Collation',
    'collation',
    'schema',
    [
      ['provider', 'Provider'],
      ['locale', 'Locale'],
      ['deterministic', 'Deterministic'],
      ['rules', 'Rules'],
    ],
    (o) => {
      const c = as(o, 'collation')
      return {
        provider: PROVIDER[c.provider],
        locale: c.locale ?? (c.collate === c.ctype ? c.collate : `${c.collate ?? ''} / ${c.ctype ?? ''}`),
        deterministic: flag(c.deterministic),
        rules: c.rules,
      }
    },
  ),
  readOnly(
    'cast',
    'Cast',
    'cast',
    'database',
    [
      ['source', 'From'],
      ['target', 'To'],
      ['function', 'Function'],
      ['context', 'Applied'],
      ['method', 'Method'],
    ],
    (o) => {
      const c = as(o, 'cast')
      return {
        source: c.source,
        target: c.target,
        function: c.func,
        context: CAST_CONTEXT[c.context],
        method: CAST_METHOD[c.method],
      }
    },
    { refName: (o) => `${as(o, 'cast').source} AS ${as(o, 'cast').target}` },
  ),
  readOnly(
    'language',
    'Language',
    'language',
    'database',
    [
      ['trusted', 'Trusted'],
      ['handler', 'Handler'],
      ['inline', 'Inline handler'],
      ['validator', 'Validator'],
    ],
    (o) => {
      const l = as(o, 'language')
      return { trusted: flag(l.trusted), handler: l.handler, inline: l.inline, validator: l.validator }
    },
  ),
  readOnly(
    'operator',
    'Operator',
    'operator',
    'schema',
    [
      ['left', 'Left operand'],
      ['right', 'Right operand'],
      ['procedure', 'Function'],
      ['commutator', 'Commutator'],
      ['negator', 'Negator'],
    ],
    (o) => {
      const x = as(o, 'operator')
      return {
        left: x.left,
        right: x.right,
        procedure: x.procedure,
        commutator: x.commutator,
        negator: x.negator,
      }
    },
    { refName: (o) => `${o.name}(${as(o, 'operator').left ?? 'NONE'},${as(o, 'operator').right ?? 'NONE'})` },
  ),
  readOnly(
    'operator-class',
    'Operator class',
    'operatorClass',
    'schema',
    [
      ['accessMethod', 'Access method'],
      ['forType', 'For type'],
      ['family', 'Family'],
      ['default', 'Default for the type'],
      ['members', 'Operators and functions'],
    ],
    (o) => {
      const c = as(o, 'operatorClass')
      return {
        accessMethod: c.accessMethod,
        forType: c.forType,
        family: c.family,
        default: flag(c.isDefault),
        members: list(c.members.map((m) => m.text)),
      }
    },
    { refName: (o) => `${o.name} USING ${as(o, 'operatorClass').accessMethod}` },
  ),
  readOnly(
    'operator-family',
    'Operator family',
    'operatorFamily',
    'schema',
    [
      ['accessMethod', 'Access method'],
      ['members', 'Operators and functions outside a class'],
    ],
    (o) => {
      const f = as(o, 'operatorFamily')
      return { accessMethod: f.accessMethod, members: list(f.members.map((m) => m.text)) }
    },
    { refName: (o) => `${o.name} USING ${as(o, 'operatorFamily').accessMethod}` },
  ),
  readOnly(
    'aggregate',
    'Aggregate',
    'function',
    'schema',
    [
      ['arguments', 'Arguments'],
      ['options', 'Definition'],
    ],
    (o) => {
      const f = as(o, 'function')
      return {
        arguments: f.aggregate?.arguments ?? f.identityArguments,
        options: list((f.aggregate?.options ?? []).map(([k, v]) => `${k} = ${v}`)),
      }
    },
    {
      is: (o) => o.kind === 'function' && o.variety === 'a',
      refName: (o) => `${o.name}(${as(o, 'function').identityArguments})`,
    },
  ),
  readOnly(
    'text-search-configuration',
    'Text search configuration',
    'textSearchConfiguration',
    'schema',
    [
      ['parser', 'Parser'],
      ['mappings', 'Token types and their dictionaries'],
    ],
    (o) => {
      const c = as(o, 'textSearchConfiguration')
      return {
        parser: c.parser,
        mappings: list(c.mappings.map((m) => `${m.token}: ${m.dictionaries.join(', ')}`)),
      }
    },
  ),
  readOnly(
    'text-search-dictionary',
    'Text search dictionary',
    'textSearchDictionary',
    'schema',
    [
      ['template', 'Template'],
      ['options', 'Options'],
    ],
    (o) => {
      const d = as(o, 'textSearchDictionary')
      return { template: d.template, options: d.options }
    },
  ),
  ...(['textSearchParser', 'textSearchTemplate'] as const).map((model) =>
    readOnly(
      model === 'textSearchParser' ? 'text-search-parser' : 'text-search-template',
      model === 'textSearchParser' ? 'Text search parser' : 'Text search template',
      model,
      'schema',
      [['functions', 'Functions']],
      (o) => ({ functions: list(as(o, model).functions.map(([k, v]) => `${k} = ${v}`)) }),
    ),
  ),
  readOnly(
    'statistics',
    'Extended statistics',
    'statistics',
    'schema',
    [
      ['definition', 'Definition'],
      ['target', 'Statistics target'],
    ],
    (o) => {
      const s = as(o, 'statistics')
      return { definition: s.def, target: s.target === null ? null : String(s.target) }
    },
  ),
  readOnly(
    'access-method',
    'Access method',
    'accessMethod',
    'database',
    [
      ['type', 'For'],
      ['handler', 'Handler'],
    ],
    (o) => {
      const m = as(o, 'accessMethod')
      return { type: m.type === 't' ? 'tables' : 'indexes', handler: m.handler }
    },
  ),
  readOnly(
    'conversion',
    'Conversion',
    'conversion',
    'schema',
    [
      ['from', 'From encoding'],
      ['to', 'To encoding'],
      ['function', 'Function'],
      ['default', 'Default'],
    ],
    (o) => {
      const c = as(o, 'conversion')
      return { from: c.from, to: c.to, function: c.func, default: flag(c.isDefault) }
    },
  ),
  readOnly(
    'transform',
    'Transform',
    'transform',
    'database',
    [
      ['type', 'Type'],
      ['language', 'Language'],
      ['fromSql', 'From SQL'],
      ['toSql', 'To SQL'],
    ],
    (o) => {
      const t = as(o, 'transform')
      return { type: t.type, language: t.language, fromSql: t.fromSql, toSql: t.toSql }
    },
    { refName: (o) => `${as(o, 'transform').type} LANGUAGE ${as(o, 'transform').language}` },
  ),
  readOnly(
    'publication',
    'Publication',
    'publication',
    'database',
    [
      ['allTables', 'All tables'],
      ['publish', 'Publishes'],
      ['tables', 'Tables'],
      ['schemas', 'Schemas'],
      ['viaRoot', 'Through the partition root'],
    ],
    (o) => {
      const pub = as(o, 'publication')
      return {
        allTables: flag(pub.allTables),
        publish: pub.publish.join(', '),
        tables: list(
          pub.tables.map(
            (t) =>
              `${t.schema}.${t.name}${t.columns ? ` (${t.columns.join(', ')})` : ''}${t.where ? ` WHERE ${t.where}` : ''}`,
          ),
        ),
        schemas: list(pub.schemas),
        viaRoot: flag(pub.viaRoot),
      }
    },
    { is: (o) => o.kind === 'publication' && o.create },
  ),
]

export const MORE_KINDS: readonly Kind[] = [wrapper, server, mapping, foreignTable, ...minor]
void lines
