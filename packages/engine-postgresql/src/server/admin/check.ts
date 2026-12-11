import { PgEngineError } from '../errors.ts'
import type { AccountChange } from './accounts.ts'
import type { PrivilegeTarget } from './role-sql.ts'

/**
 * Reads a change that came from outside the package (the neutral port takes the engine's own change
 * objects as plain data). Every member is checked before a statement is built from it: a member of
 * the wrong type is refused here, never written into SQL by accident (a string where a list of
 * names is meant would be read letter by letter).
 */

type Bag = Readonly<Record<string, unknown>>

const bad = (what: string): never => {
  throw new PgEngineError('other', `The change is not valid: ${what}`)
}

class Reader {
  readonly #seen = new Set<string>()
  constructor(
    readonly bag: Bag,
    readonly where: string,
  ) {}
  #get(name: string): unknown {
    this.#seen.add(name)
    return this.bag[name]
  }
  str(name: string): string {
    const v = this.#get(name)
    if (typeof v !== 'string') return bad(`${this.where}${name} must be text`)
    return v
  }
  optStr(name: string): string | undefined {
    const v = this.#get(name)
    if (v === undefined) return undefined
    if (typeof v !== 'string') return bad(`${this.where}${name} must be text`)
    return v
  }
  /** Text, null, or absent. */
  nullStr(name: string): string | null | undefined {
    const v = this.#get(name)
    if (v === undefined || v === null) return v
    if (typeof v !== 'string') return bad(`${this.where}${name} must be text or null`)
    return v
  }
  bool(name: string): boolean | undefined {
    const v = this.#get(name)
    if (v === undefined) return undefined
    if (typeof v !== 'boolean') return bad(`${this.where}${name} must be true or false`)
    return v
  }
  int(name: string): number | undefined {
    const v = this.#get(name)
    if (v === undefined) return undefined
    if (typeof v !== 'number' || !Number.isInteger(v))
      return bad(`${this.where}${name} must be a whole number`)
    return v
  }
  oneOf<T extends string>(name: string, values: readonly T[]): T {
    const v = this.#get(name)
    if (typeof v !== 'string' || !values.includes(v as T)) {
      return bad(`${this.where}${name} must be one of ${values.join(', ')}`)
    }
    return v as T
  }
  optOneOf<T extends string>(name: string, values: readonly T[]): T | undefined {
    if (this.bag[name] !== undefined) return this.oneOf(name, values)
    this.#seen.add(name)
    return undefined
  }
  strs(name: string, nullable = false): (string | null)[] {
    const v = this.#get(name)
    if (!Array.isArray(v)) return bad(`${this.where}${name} must be a list`)
    for (const item of v) {
      if (typeof item !== 'string' && !(nullable && item === null)) {
        return bad(`${this.where}${name} must be a list of names`)
      }
    }
    return [...v] as (string | null)[]
  }
  optStrs(name: string): string[] | undefined {
    if (this.bag[name] !== undefined) return this.strs(name) as string[]
    this.#seen.add(name)
    return undefined
  }
  list(name: string): unknown[] {
    const v = this.#get(name)
    if (!Array.isArray(v)) return bad(`${this.where}${name} must be a list`)
    return [...v]
  }
  obj(name: string): Reader {
    const v = this.#get(name)
    if (typeof v !== 'object' || v === null || Array.isArray(v))
      return bad(`${this.where}${name} must be an object`)
    return new Reader(v as Bag, `${this.where}${name}.`)
  }
  /** A member nobody read is a mistake of the caller, not something to ignore. */
  done(): void {
    for (const name of Object.keys(this.bag)) {
      if (!this.#seen.has(name) && this.bag[name] !== undefined) bad(`${this.where}${name} is not known`)
    }
  }
}

/** Members that are present only when they have a value (exactOptionalPropertyTypes). */
function defined<T extends object>(o: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v
  return out as { [K in keyof T]: Exclude<T[K], undefined> }
}

function attributes(r: Reader) {
  return {
    superuser: r.bool('superuser'),
    createDb: r.bool('createDb'),
    createRole: r.bool('createRole'),
    inherit: r.bool('inherit'),
    login: r.bool('login'),
    replication: r.bool('replication'),
    bypassRls: r.bool('bypassRls'),
    connectionLimit: r.int('connectionLimit'),
    validUntil: r.nullStr('validUntil'),
    password: r.nullStr('password'),
  }
}

/** Objects one grant on many objects may name: a page of a schema's objects, with room to spare. */
export const MANY_OBJECTS = 5000

const TARGET_KINDS = [
  'database',
  'schema',
  'table',
  'column',
  'sequence',
  'function',
  'type',
  'parameter',
] as const

function target(r: Reader): PrivilegeTarget {
  const kind = r.oneOf('kind', TARGET_KINDS)
  let t: PrivilegeTarget
  switch (kind) {
    case 'database':
    case 'parameter':
      t = { kind, name: r.str('name') }
      break
    case 'schema':
      t = { kind, schema: r.str('schema') }
      break
    case 'column':
      t = { kind, schema: r.str('schema'), table: r.str('table'), column: r.str('column') }
      break
    case 'function':
      t = { kind, schema: r.str('schema'), name: r.str('name'), args: r.str('args') }
      break
    default:
      t = { kind, schema: r.str('schema'), name: r.str('name') }
  }
  r.done()
  return t
}

function privileges(r: Reader): readonly string[] | 'ALL' {
  return r.bag.privileges === 'ALL' ? (r.str('privileges') as 'ALL') : (r.strs('privileges') as string[])
}

export const ACCOUNT_CHANGE_KINDS = [
  'create-role',
  'alter-role',
  'drop-roles',
  'membership',
  'setting',
  'privilege',
  'privilege-many',
  'default-privilege',
  'reassign-owned',
  'drop-owned',
] as const

export function readPrivilegeTarget(value: unknown): PrivilegeTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return bad('a target must be an object')
  return target(new Reader(value as Bag, 'target.'))
}

export function readAccountChange(value: unknown): AccountChange {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad('it must be an object')
  const r = new Reader(value as Bag, '')
  const kind = r.oneOf('kind', ACCOUNT_CHANGE_KINDS)
  let out: AccountChange
  switch (kind) {
    case 'create-role': {
      const role = r.obj('role')
      out = {
        kind,
        role: defined({
          name: role.str('name'),
          ...attributes(role),
          comment: role.nullStr('comment'),
          memberOf: role.optStrs('memberOf'),
        }),
      }
      role.done()
      break
    }
    case 'alter-role': {
      const change = r.obj('change')
      out = {
        kind,
        name: r.str('name'),
        change: defined({
          ...attributes(change),
          comment: change.nullStr('comment'),
          rename: change.optStr('rename'),
        }),
      }
      change.done()
      break
    }
    case 'drop-roles':
      out = defined({ kind, names: r.strs('names') as string[], ifExists: r.bool('ifExists') })
      break
    case 'membership':
      out = defined({
        kind,
        action: r.oneOf('action', ['grant', 'revoke'] as const),
        role: r.str('role'),
        member: r.str('member'),
        admin: r.bool('admin'),
        inherit: r.bool('inherit'),
        set: r.bool('set'),
        optionOnly: r.optOneOf('optionOnly', ['admin', 'inherit', 'set'] as const),
        grantedBy: r.optStr('grantedBy'),
        cascade: r.bool('cascade'),
      })
      break
    case 'setting': {
      const v = r.nullStr('value')
      if (v === undefined) return bad('value must be text or null')
      out = defined({
        kind,
        role: r.optStr('role'),
        database: r.optStr('database'),
        name: r.str('name'),
        value: v,
      })
      break
    }
    case 'privilege':
      out = defined({
        kind,
        action: r.oneOf('action', ['grant', 'revoke'] as const),
        target: target(r.obj('target')),
        privileges: privileges(r),
        grantees: r.strs('grantees', true),
        grantOption: r.bool('grantOption'),
        grantedBy: r.optStr('grantedBy'),
        cascade: r.bool('cascade'),
      })
      break
    case 'privilege-many': {
      const objects = r.list('objects').map((o, i) => {
        if (typeof o !== 'object' || o === null || Array.isArray(o))
          return bad(`objects.${i} must be an object`)
        return target(new Reader(o as Bag, `objects.${i}.`))
      })
      if (objects.length > MANY_OBJECTS) return bad(`at most ${MANY_OBJECTS} objects are taken at once`)
      const all = r.bag.allIn === undefined ? undefined : r.obj('allIn')
      const allIn =
        all === undefined
          ? undefined
          : {
              schema: all.str('schema'),
              kinds: all
                .strs('kinds')
                .map((k) =>
                  k === 'tables' || k === 'sequences' || k === 'routines'
                    ? k
                    : bad('allIn.kinds must be tables, sequences or routines'),
                ),
            }
      all?.done()
      out = defined({
        kind,
        action: r.oneOf('action', ['grant', 'revoke'] as const),
        objects,
        allIn,
        privileges: privileges(r),
        grantees: r.strs('grantees', true),
        grantOption: r.bool('grantOption'),
        cascade: r.bool('cascade'),
      })
      break
    }
    case 'default-privilege':
      out = defined({
        kind,
        action: r.oneOf('action', ['grant', 'revoke'] as const),
        forRole: r.optStr('forRole'),
        inSchema: r.optStr('inSchema'),
        objects: r.oneOf('objects', ['tables', 'sequences', 'functions', 'types', 'schemas'] as const),
        privileges: privileges(r),
        grantees: r.strs('grantees', true),
        grantOption: r.bool('grantOption'),
        cascade: r.bool('cascade'),
      })
      break
    case 'reassign-owned':
      out = { kind, from: r.strs('from') as string[], to: r.str('to') }
      break
    case 'drop-owned':
      out = defined({ kind, roles: r.strs('roles') as string[], cascade: r.bool('cascade') })
      break
  }
  r.done()
  return out
}
