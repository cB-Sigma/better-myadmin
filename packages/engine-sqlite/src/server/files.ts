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
 * When a file is covered by more than one entry (a file entry inside a configured directory, or a
 * directory inside another), only the most specific entry decides who may open it and who may
 * change it: a file entry over any directory entry, and a deeper directory over the one around
 * it. That holds whichever name the file is reached by, so an entry open to everyone cannot
 * uncover a file a narrower entry keeps for some people.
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
  /** Set by rulesForPerson: the person may not open what this rule governs. */
  hidden?: boolean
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
  /** Set by rulesForPerson: the person may not open what this rule governs. */
  hidden?: boolean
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
  // two entries for one path would leave it to their order which one decides
  const seen = (rules: readonly { path: string }[], what: string) => {
    const at = new Map<string, number>()
    rules.forEach((r, i) => {
      const key = samePathKey(r.path)
      const first = at.get(key)
      if (first !== undefined)
        throw config(`${what}[${i}] names the same path as ${what}[${first}]: one entry per path`)
      at.set(key, i)
    })
  }
  seen(files, 'sqlite_files')
  seen(directories, 'sqlite_directories')
  return { files, directories }
}

/** A path as written, without what does not change where it leads (`//`, `/./`, a trailing `/`). */
function samePathKey(path: string): string {
  const parts: string[] = []
  for (const part of path.split(/[\\/]+/)) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return parts.join('/')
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
 * The rules as one person has them: a rule whose `allow` block does not name them is hidden (no
 * database it governs is listed or opened, whatever name it is asked for by), and a rule that does
 * not grant them writing is read-only for them whatever `read_only` says. Hidden rules are kept:
 * they still govern their files, so a broader rule cannot uncover them. Without a person (a
 * request nobody signed in for) there are no rules at all.
 */
export function rulesForPerson(settings: FileSettings, person: FilePerson | undefined): FileSettings {
  if (person === undefined) return { files: [], directories: [] }
  const mayOpen = (a: AllowRule) => a.open === null || allowedBy(a.open, person) || allowedBy(a.write, person)
  const forPerson = <R extends FileRule | DirectoryRule>(rule: R): R => ({
    ...rule,
    readOnly: rule.readOnly || !allowedBy(rule.allow.write, person),
    hidden: !mayOpen(rule.allow),
  })
  return { files: settings.files.map(forPerson), directories: settings.directories.map(forPerson) }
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

type Rule = FileRule | DirectoryRule

/**
 * The real path a file rule stands for: the file in its real directory. A rule that names a link
 * opens nothing (fileOfRule refuses it), and governs nothing either: only the file itself is meant.
 */
function pathOfFileRule(rule: FileRule): string | null {
  const parent = realDirectory(dirname(rule.path))
  return parent === null ? null : join(parent, basename(rule.path))
}

/** How deep below a directory rule's real directory the file is (1: in it), or null when the rule does not cover it. */
function depthUnder(rule: DirectoryRule, path: string, root: string | null): number | null {
  if (root === null || !path.startsWith(root + sep)) return null
  const parts = path.slice(root.length + 1).split(sep)
  if ((!rule.recursive && parts.length > 1) || parts.length > MAX_DEPTH + 1) return null
  if (!hasExtension(parts[parts.length - 1] as string, rule.extensions)) return null
  return parts.length
}

/**
 * The rule that decides for a file (by its real path): a file rule for it over any directory rule,
 * and of the directory rules the one whose directory is deepest. Two rules at the same level
 * (two names of one directory, two file rules for one file through links) leave it undecided, and
 * the file is refused rather than given to either.
 */
function governingRule(settings: FileSettings, path: string): Rule | null {
  const files = settings.files.filter((r) => pathOfFileRule(r) === path)
  if (files.length > 1)
    throw new FileRuleError('refused', 'More than one file entry of this server names that file')
  if (files.length === 1) return files[0] as FileRule
  let best: DirectoryRule | null = null
  let bestRoot = -1
  let tie = false
  for (const rule of settings.directories) {
    const root = realDirectory(rule.path)
    if (depthUnder(rule, path, root) === null) continue
    const level = (root as string).length
    if (level > bestRoot) {
      best = rule
      bestRoot = level
      tie = false
    } else if (level === bestRoot) tie = true
  }
  if (tie)
    throw new FileRuleError('refused', 'More than one directory entry of this server names that directory')
  return best
}

/** The candidates for a name, in order: the rule that names it and how to find its file. */
function* candidates(settings: FileSettings, name: string): Generator<[Rule, () => DatabaseFile]> {
  for (const rule of settings.files) {
    if (nameOfRule(rule) === name) yield [rule, () => fileOfRule(rule)]
  }
  for (const rule of settings.directories) {
    if (rule.prefix === '') {
      // a name with a prefix another rule owns is that rule's
      if (settings.directories.some((d) => d.prefix !== '' && name.startsWith(`${d.prefix}/`))) continue
      yield [rule, () => fileInDirectory(rule, name, name)]
    } else if (name.startsWith(`${rule.prefix}/`)) {
      yield [rule, () => fileInDirectory(rule, name, name.slice(rule.prefix.length + 1))]
    }
  }
}

/** A database, the rule whose name found it and the rule that decides for it. */
function resolveWithRule(
  settings: FileSettings,
  name: string,
): { file: DatabaseFile; via: Rule; rule: Rule } {
  if (typeof name !== 'string' || nameIssue(name) !== null)
    throw new FileRuleError('not-found', 'There is no database of that name')
  for (const [via, find] of candidates(settings, name)) {
    // a rule the person may not open names nothing for them
    if (via.hidden === true) continue
    let file: DatabaseFile
    try {
      file = find()
    } catch (e) {
      // a file rule decides for its name; a directory that has no such file leaves it to the next
      if (e instanceof FileRuleError && e.kind === 'not-found' && 'prefix' in via) continue
      throw e
    }
    const rule = governingRule(settings, file.path) ?? via
    // a narrower rule keeps the file from this person: as if this rule had no such file
    if (rule.hidden === true) continue
    return { file: { ...file, readOnly: rule.readOnly || !canWrite(file.path) }, via, rule }
  }
  throw new FileRuleError('not-found', `There is no database "${name}"`)
}

/**
 * The file of a database name, checked against the rules as the file system is now. File rules are
 * read first, then the directories in their order: the first rule that names it finds the file,
 * and the most specific rule that covers the file decides whether, and how, it is opened.
 */
export function resolveDatabase(settings: FileSettings, name: string): DatabaseFile {
  return resolveWithRule(settings, name).file
}

/**
 * Every database the rules offer now, by name: each file once, under the name its deciding rule
 * gives it. A configured file that is not there, a directory that is not there and anything
 * `resolveDatabase` would refuse are left out.
 */
export function listDatabaseFiles(settings: FileSettings): DatabaseFile[] {
  const out = new Map<string, DatabaseFile>()
  const paths = new Set<string>()
  const add = (rule: Rule, name: string) => {
    if (out.size >= MAX_DATABASES) return
    try {
      const r = resolveWithRule(settings, name)
      // listed by the rule that decides for it, under that rule's name
      if (r.via !== rule || r.rule !== rule) return
      if (out.has(r.file.name) || paths.has(r.file.path)) return
      out.set(r.file.name, r.file)
      paths.add(r.file.path)
    } catch (e) {
      if (!(e instanceof FileRuleError)) throw e
    }
  }
  for (const rule of settings.files) if (rule.hidden !== true) add(rule, nameOfRule(rule))
  for (const rule of settings.directories) {
    if (rule.hidden === true) continue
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
          // through the same door as a name from outside
          add(rule, rule.prefix === '' ? rel : `${rule.prefix}/${rel}`)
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
