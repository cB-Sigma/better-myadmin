/**
 * Access control lists as PostgreSQL prints them (`aclitem`: `grantee=privileges/grantor`, the
 * manual's "Privileges" chapter, table "ACL Privilege Abbreviations"), and the privileges each kind
 * of object has.
 */

/** The letter of each privilege in an `aclitem`. */
export const PRIVILEGE_LETTERS: Readonly<Record<string, string>> = {
  r: 'SELECT',
  a: 'INSERT',
  w: 'UPDATE',
  d: 'DELETE',
  D: 'TRUNCATE',
  x: 'REFERENCES',
  t: 'TRIGGER',
  X: 'EXECUTE',
  U: 'USAGE',
  C: 'CREATE',
  c: 'CONNECT',
  T: 'TEMPORARY',
  s: 'SET',
  A: 'ALTER SYSTEM',
  m: 'MAINTAIN',
}

export type AclObjectKind =
  | 'database'
  | 'schema'
  | 'table'
  | 'column'
  | 'sequence'
  | 'function'
  | 'type'
  | 'parameter'

/** MAINTAIN exists from PostgreSQL 17. */
const MAINTAIN_FROM = 170000

/** The privileges an object of a kind can be granted, in the order the manual lists them. */
export function privilegesOf(kind: AclObjectKind, versionNum: number): string[] {
  switch (kind) {
    case 'database':
      return ['CREATE', 'CONNECT', 'TEMPORARY']
    case 'schema':
      return ['USAGE', 'CREATE']
    case 'table':
      return [
        'SELECT',
        'INSERT',
        'UPDATE',
        'DELETE',
        'TRUNCATE',
        'REFERENCES',
        'TRIGGER',
        ...(versionNum >= MAINTAIN_FROM ? ['MAINTAIN'] : []),
      ]
    case 'column':
      return ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']
    case 'sequence':
      return ['USAGE', 'SELECT', 'UPDATE']
    case 'function':
      return ['EXECUTE']
    case 'type':
      return ['USAGE']
    case 'parameter':
      return ['SET', 'ALTER SYSTEM']
  }
}

export interface AclEntry {
  /** The role the privileges are granted to; null is PUBLIC. */
  grantee: string | null
  grantor: string
  privileges: { privilege: string; grantable: boolean }[]
}

/** Reads a role name at `from`: bare up to the stop character, or double-quoted with `""` for a quote. */
function readName(text: string, from: number, stop: string): [name: string, next: number] {
  if (text[from] !== '"') {
    const end = text.indexOf(stop, from)
    const to = end === -1 ? text.length : end
    return [text.slice(from, to), to]
  }
  let name = ''
  let i = from + 1
  for (;;) {
    if (i >= text.length) throw new RangeError(`Unterminated role name in the ACL entry ${text}`)
    if (text[i] === '"') {
      if (text[i + 1] === '"') {
        name += '"'
        i += 2
        continue
      }
      return [name, i + 1]
    }
    name += text[i]
    i++
  }
}

/** One `aclitem` as text. */
export function parseAclItem(text: string): AclEntry {
  const [grantee, afterGrantee] = readName(text, 0, '=')
  if (text[afterGrantee] !== '=') throw new RangeError(`Not an ACL entry: ${text}`)
  const privileges: AclEntry['privileges'] = []
  let i = afterGrantee + 1
  while (i < text.length && text[i] !== '/') {
    const letter = text[i] as string
    const privilege = PRIVILEGE_LETTERS[letter]
    if (privilege === undefined)
      throw new RangeError(`Unknown privilege "${letter}" in the ACL entry ${text}`)
    const grantable = text[i + 1] === '*'
    privileges.push({ privilege, grantable })
    i += grantable ? 2 : 1
  }
  if (text[i] !== '/') throw new RangeError(`The ACL entry ${text} names no grantor`)
  const [grantor] = readName(text, i + 1, '\u0000')
  return { grantee: grantee === '' && text[0] !== '"' ? null : grantee, grantor, privileges }
}

export const parseAcl = (items: readonly (string | null)[]): AclEntry[] =>
  items.filter((i): i is string => i !== null).map(parseAclItem)
