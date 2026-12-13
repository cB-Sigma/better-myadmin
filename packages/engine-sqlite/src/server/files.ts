/**
 * Which files a SQLite server may open. A server's configuration names them: single files, and
 * directories whose files with certain endings are databases. A database is known to everything
 * outside this module by its name in that list; a name is turned into a path here and nowhere
 * else, and the path is checked again by the process that opens it.
 *
 * What is refused: a name that is not on the list or steps out of its directory (`..`, an absolute
 * path, an empty or dotted segment), a path with a symbolic link below a configured directory, a
 * configured file that is itself a symbolic link, anything that is not a regular file (a
 * directory, a device, a FIFO, a socket), and a path SQLite would read as something other than a
 * plain file name (`file:` URIs, `:memory:`, an empty name).
 *
 * The module has no dependency beside Node and uses only syntax that disappears when types are
 * stripped: the connection process loads it as it is.
 */
import { constants, accessSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'

/**
 * Who may use the databases of a rule (its `allow` block). An entry is `*` (everyone signed in),
 * `group:<name>` (a sign-on group or role), or a user name or e-mail address.
 */
export interface AllowRule {
  /** Who may open them; null when the rule does not say: everyone signed in. */
  open: string[] | null
  /** Who may change them (and open them); nobody when the rule does not say. */
  write: string[]
}

/** The person a request is for: what an `allow` block is matched against. */
export interface FilePerson {
  user: string
  email?: string
  groups: readonly string[]
}

export interface FileRule {
  path: string
  /** The name the database is listed under; the file name when absent. */
  name: string | null
  /** True unless the rule says `read_only: false`: writing is granted, never assumed. */
  readOnly: boolean
  allow: AllowRule
}

export interface DirectoryRule {
  path: string
  /** A prefix of the names of its databases (`prefix/file.db`); '' for none. */
  prefix: string
  /** Lower case, each with its dot. */
  extensions: string[]
  recursive: boolean
  readOnly: boolean
  allow: AllowRule
}

/** The file rules of a server: plain data, sent to a connection process as they are. */
export interface FileSettings {
  files: FileRule[]
  directories: DirectoryRule[]
}

/** A database the rules allow, with the path that is opened for it. */
export interface DatabaseFile {
  name: string
  /** Absolute, with every symbolic link resolved. */
  path: string
  /** By its rule, or because the file or its directory cannot be written to. */
  readOnly: boolean
  /** Size in bytes. */
  bytes: number
  /** The file and the device it is on, to see after opening that it is still the same. */
  dev: number
  ino: number
}

export type FileRuleErrorKind = 'config' | 'not-found' | 'refused'

/** Why a database cannot be opened, or what is wrong with the rules. */
export class FileRuleError extends Error {
  kind: FileRuleErrorKind
  constructor(kind: FileRuleErrorKind, message: string) {
    super(message)
    this.name = 'FileRuleError'
    this.kind = kind
  }
}

export const DEFAULT_EXTENSIONS: readonly string[] = ['.db', '.sqlite', '.sqlite3', '.db3']

/** How deep a recursive directory rule looks. */
const MAX_DEPTH = 8
/** How many databases one server lists. */
export const MAX_DATABASES = 5000

const FILE_KEYS = ['path', 'name', 'read_only', 'allow']
const DIRECTORY_KEYS = ['path', 'name', 'extensions', 'recursive', 'read_only', 'allow']
const ALLOW_KEYS = ['open', 'write']

const config = (message: string) => new FileRuleError('config', message)

function record(value: unknown, what: string, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw config(`${what} must be a record`)
  // a misspelt key must not be read as its default: `readonly` for `read_only` would grant writing
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw config(`${what} has an unknown setting "${key}"`)
  }
  return value as Record<string, unknown>
}

function text(value: unknown, what: string, fallback: string): string {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw config(`${what} must be text`)
  return value
}

function flag(value: unknown, what: string, fallback = false): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw config(`${what} must be true or false`)
  return value
}

function absolutePath(value: unknown, what: string): string {
  const path = text(value, what, '')
  if (path === '') throw config(`${what} is missing`)
  if (path.includes('\0')) throw config(`${what} contains a NUL character`)
  if (!isAbsolute(path)) throw config(`${what} must be an absolute path`)
  return path
}

/** One list of an `allow` block: a name or a list of names, each `*`, `group:<name>`, a user or an e-mail address. */
function people(value: unknown, what: string): string[] {
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list)) throw config(`${what} must be a name or a list of names`)
  return list.map((entry, i) => {
    if (typeof entry !== 'string') throw config(`${what}[${i}] must be text`)
    const name = entry.trim()
    if (name === '' || name === 'group:') throw config(`${what}[${i}] names nobody`)
    if (name.includes('\0')) throw config(`${what}[${i}] contains a NUL character`)
    return name
  })
}

function allowRule(value: unknown, what: string): AllowRule {
  if (value === undefined || value === null) return { open: null, write: [] }
  const r = record(value, what, ALLOW_KEYS)
  return {
    open: r.open === undefined || r.open === null ? null : people(r.open, `${what}.open`),
    write: r.write === undefined || r.write === null ? [] : people(r.write, `${what}.write`),
  }
}

/** A database name, or a prefix of names: segments separated by `/`, none of them empty or dotted. */
function nameIssue(name: string): string | null {
  if (name === '') return 'is empty'
  if (name.includes('\0')) return 'contains a NUL character'
  if (name.includes('\\')) return 'contains a backslash'
  for (const part of name.split('/')) {
    if (part === '') return 'has an empty segment'
    if (part === '.' || part === '..') return 'has a dotted segment'
  }
  return null
}

/** The file rules in a server's settings (`sqlite_files`, `sqlite_directories`); throws for rules that are malformed. */
export function readFileSettings(server: { readonly [setting: string]: unknown }): FileSettings {
  const list = (value: unknown, what: string): unknown[] => {
    if (value === undefined || value === null) return []
    if (!Array.isArray(value)) throw config(`${what} must be a list`)
    return value
  }
  const files = list(server.sqlite_files, 'sqlite_files').map((item, i): FileRule => {
    const what = `sqlite_files[${i}]`
    const r = record(item, what, FILE_KEYS)
    const name = text(r.name, `${what}.name`, '')
    if (name !== '') {
      const issue = nameIssue(name)
      if (issue !== null) throw config(`${what}.name ${issue}`)
    }
    return {
      path: absolutePath(r.path, `${what}.path`),
      name: name === '' ? null : name,
      readOnly: flag(r.read_only, `${what}.read_only`, true),
      allow: allowRule(r.allow, `${what}.allow`),
    }
  })
  const directories = list(server.sqlite_directories, 'sqlite_directories').map((item, i): DirectoryRule => {
    const what = `sqlite_directories[${i}]`
    const r = record(item, what, DIRECTORY_KEYS)
    const prefix = text(r.name, `${what}.name`, '')
    if (prefix !== '') {
      const issue = nameIssue(prefix)
      if (issue !== null) throw config(`${what}.name ${issue}`)
    }
    // one text (".db .sqlite") or a list of them
    const given =
      Array.isArray(r.extensions) && r.extensions.every((e) => typeof e === 'string')
        ? r.extensions.join(' ')
        : r.extensions
    if (Array.isArray(r.extensions) && r.extensions.length === 0)
      throw config(`${what}.extensions names no ending`)
    const extensions = text(given, `${what}.extensions`, DEFAULT_EXTENSIONS.join(' '))
      .split(/[\s,]+/)
      .filter((e) => e !== '')
      .map((e) => e.toLowerCase())
    if (extensions.length === 0) throw config(`${what}.extensions names no ending`)
    for (const e of extensions) {
      if (!/^\.[a-z0-9_-]+$/.test(e))
        throw config(`${what}.extensions: "${e}" is not a file name ending like ".db"`)
    }
    return {
      path: absolutePath(r.path, `${what}.path`),
      prefix,
      extensions,
      recursive: flag(r.recursive, `${what}.recursive`),
      readOnly: flag(r.read_only, `${what}.read_only`, true),
      allow: allowRule(r.allow, `${what}.allow`),
    }
  })
  return { files, directories }
}

/** Whether one of the entries of an `allow` list names the person. */
export function allowedBy(entries: readonly string[], person: FilePerson): boolean {
  return entries.some((entry) => {
    if (entry === '*') return true
    if (entry.startsWith('group:')) return person.groups.includes(entry.slice('group:'.length))
    if (entry === person.user) return true
    // an address is matched without regard to case, as mail systems treat it
    return (
      entry.includes('@') && person.email !== undefined && entry.toLowerCase() === person.email.toLowerCase()
    )
  })
}

/**
 * The rules as one person has them: a rule whose `allow` block does not name them is left out, as
 * if it were not configured (its databases are neither listed nor opened), and a rule that does
 * not grant them writing is read-only for them whatever `read_only` says. Without a person
 * (a request nobody signed in for) there are no rules at all.
 */
export function rulesForPerson(settings: FileSettings, person: FilePerson | undefined): FileSettings {
  if (person === undefined) return { files: [], directories: [] }
  const mayOpen = (a: AllowRule) => a.open === null || allowedBy(a.open, person) || allowedBy(a.write, person)
  const readOnly = (rule: FileRule | DirectoryRule) => rule.readOnly || !allowedBy(rule.allow.write, person)
  return {
    files: settings.files.filter((r) => mayOpen(r.allow)).map((r) => ({ ...r, readOnly: readOnly(r) })),
    directories: settings.directories
      .filter((r) => mayOpen(r.allow))
      .map((r) => ({ ...r, readOnly: readOnly(r) })),
  }
}

const hasExtension = (name: string, extensions: readonly string[]) => {
  const lower = name.toLowerCase()
  // a name that is nothing but the ending (`.db`) is a hidden file, not a database
  return extensions.some((e) => lower.length > e.length && lower.endsWith(e))
}

function canWrite(path: string): boolean {
  try {
    // the directory too: SQLite keeps its journal beside the file
    accessSync(path, constants.W_OK)
    accessSync(dirname(path), constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The checks every path gets, whatever rule it came from: it is what SQLite will be handed, so it
 * must be a plain absolute file name of a regular file that is not reached through a link.
 */
function regularFile(name: string, path: string, ruleReadOnly: boolean): DatabaseFile {
  if (!isAbsolute(path) || path.includes('\0') || path.startsWith('file:') || path.startsWith(':'))
    throw new FileRuleError('refused', `"${name}" is not a file this server may open`)
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(path)
  } catch {
    throw new FileRuleError('not-found', `There is no database "${name}"`)
  }
  if (st.isSymbolicLink())
    throw new FileRuleError('refused', `"${name}" is a symbolic link: it is not opened`)
  if (!st.isFile()) throw new FileRuleError('refused', `"${name}" is not a regular file`)
  return {
    name,
    path,
    readOnly: ruleReadOnly || !canWrite(path),
    bytes: st.size,
    dev: st.dev,
    ino: st.ino,
  }
}

/** The directory of a rule with its links resolved; null when it is not there. */
function realDirectory(path: string): string | null {
  try {
    const real = realpathSync.native(path)
    return statSync(real).isDirectory() ? real : null
  } catch {
    return null
  }
}

function fileOfRule(rule: FileRule): DatabaseFile {
  const name = rule.name ?? basename(rule.path)
  // links on the way to the file are the administrator's (a linked /var); the file itself is not one
  const parent = realDirectory(dirname(rule.path))
  if (parent === null) throw new FileRuleError('not-found', `There is no database "${name}"`)
  return regularFile(name, join(parent, basename(rule.path)), rule.readOnly)
}

const nameOfRule = (rule: FileRule) => rule.name ?? basename(rule.path)

function fileInDirectory(rule: DirectoryRule, name: string, relative: string): DatabaseFile {
  const parts = relative.split('/')
  // a name the rule could not have listed is no database of it, whatever is at that path
  if (
    nameIssue(relative) !== null ||
    (!rule.recursive && parts.length > 1) ||
    parts.length > MAX_DEPTH + 1 ||
    !hasExtension(parts[parts.length - 1] as string, rule.extensions)
  )
    throw new FileRuleError('not-found', `There is no database "${name}"`)
  const root = realDirectory(rule.path)
  if (root === null) throw new FileRuleError('not-found', `There is no database "${name}"`)
  const candidate = join(root, ...parts)
  // `join` has resolved nothing a segment check let through, but the rule is checked on the result
  if (candidate !== root + sep + parts.join(sep))
    throw new FileRuleError('refused', `"${name}" is not a database of this server`)
  let real: string
  try {
    real = realpathSync.native(candidate)
  } catch {
    throw new FileRuleError('not-found', `There is no database "${name}"`)
  }
  // the resolved path is the path asked for: nothing below the directory is a symbolic link
  if (real !== candidate)
    throw new FileRuleError('refused', `"${name}" is reached through a symbolic link: it is not opened`)
  return regularFile(name, real, rule.readOnly)
}

/**
 * The file of a database name, checked against the rules as the file system is now. File rules are
 * read first, then the directories in their order: the first rule that names it decides.
 */
export function resolveDatabase(settings: FileSettings, name: string): DatabaseFile {
  if (typeof name !== 'string' || nameIssue(name) !== null)
    throw new FileRuleError('not-found', 'There is no database of that name')
  for (const rule of settings.files) {
    if (nameOfRule(rule) === name) return fileOfRule(rule)
  }
  for (const rule of settings.directories) {
    if (rule.prefix === '') {
      // a name with a prefix another rule owns is that rule's
      if (settings.directories.some((d) => d.prefix !== '' && name.startsWith(`${d.prefix}/`))) continue
      try {
        return fileInDirectory(rule, name, name)
      } catch (e) {
        if (e instanceof FileRuleError && e.kind === 'not-found') continue
        throw e
      }
    } else if (name.startsWith(`${rule.prefix}/`)) {
      try {
        return fileInDirectory(rule, name, name.slice(rule.prefix.length + 1))
      } catch (e) {
        if (e instanceof FileRuleError && e.kind === 'not-found') continue
        throw e
      }
    }
  }
  throw new FileRuleError('not-found', `There is no database "${name}"`)
}

/**
 * Every database the rules offer now, by name. A configured file that is not there, a directory
 * that is not there and anything `resolveDatabase` would refuse are left out.
 */
export function listDatabaseFiles(settings: FileSettings): DatabaseFile[] {
  const out = new Map<string, DatabaseFile>()
  const add = (file: () => DatabaseFile) => {
    if (out.size >= MAX_DATABASES) return
    try {
      const f = file()
      if (!out.has(f.name)) out.set(f.name, f)
    } catch (e) {
      if (!(e instanceof FileRuleError)) throw e
    }
  }
  for (const rule of settings.files) add(() => fileOfRule(rule))
  for (const rule of settings.directories) {
    const root = realDirectory(rule.path)
    if (root === null) continue
    const walk = (dir: string, relative: string, depth: number) => {
      let entries: import('node:fs').Dirent[]
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        const rel = relative === '' ? entry.name : `${relative}/${entry.name}`
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          if (rule.recursive && depth < MAX_DEPTH && !entry.name.startsWith('.'))
            walk(join(dir, entry.name), rel, depth + 1)
        } else if (entry.isFile() && hasExtension(entry.name, rule.extensions)) {
          const name = rule.prefix === '' ? rel : `${rule.prefix}/${rel}`
          // through the same door as a name from outside
          add(() => resolveDatabase(settings, name))
        }
      }
    }
    walk(root, '', 0)
  }
  return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * The file as it is at this moment, compared with what was resolved: false when the path now
 * leads to another file (it was replaced, or a link was put in its way, between the check and the
 * opening).
 */
export function sameFile(file: DatabaseFile): boolean {
  try {
    const st = lstatSync(file.path)
    return (
      st.isFile() &&
      st.dev === file.dev &&
      st.ino === file.ino &&
      realpathSync.native(file.path) === file.path
    )
  } catch {
    return false
  }
}

/**
 * The path as a `file:` URI that opens it read-only, for ATTACH (which takes no flags). Every
 * character that means something in a URI is escaped, so the path stays a path.
 */
export function readOnlyUri(path: string): string {
  let out = ''
  for (const byte of Buffer.from(path, 'utf8')) {
    const ch = String.fromCharCode(byte)
    out += /[A-Za-z0-9._~/-]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return `file:${out}?mode=ro`
}
