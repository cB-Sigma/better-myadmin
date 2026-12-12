import type { CapabilityKey } from './capabilities.ts'
import { type Cell, type CellMap, isCell, isCellMap } from './cell.ts'
import { type FieldPath, type Issue, isFieldPath } from './filter.ts'
import { type ObjectRef, isObjectRef } from './ref.ts'

/**
 * Edits as data (docs/architecture/18-multi-engine.md#data-port). A record is addressed by the
 * opaque identity the engine issued with it; the engine turns a change set into its own statements.
 */

/** Opaque to everything but the engine that issued it. Signed with the login's secret by the app. */
export type RecordId = string

export interface ChangeSet {
  container: ObjectRef
  changes: readonly Change[]
}
export type Change = InsertChange | UpdateChange | ReplaceChange | DeleteChange
export interface InsertChange {
  op: 'insert'
  values: FieldValue[]
  /**
   * The values include one for a field whose identity is 'on-request', and it is to be stored as
   * given (capability `edit.explicitIdentity`). Without it such a value is refused with an error
   * of kind 'invalid-value'.
   */
  explicitIdentity?: boolean
}
export interface UpdateChange {
  op: 'update'
  id: RecordId
  set: FieldValue[]
  /** Remove these fields from the record (capability `edit.unset`). */
  unset?: FieldPath[]
  /**
   * `RecordData.version` of the record as it was read (capability `edit.version`): the change fails
   * with an error of kind 'conflict' when the record has been changed since.
   */
  version?: string
}
/** Replace the whole record (capability `edit.replace`). */
export interface ReplaceChange {
  op: 'replace'
  id: RecordId
  record: CellMap
}
export interface DeleteChange {
  op: 'delete'
  id: RecordId
  /** As `UpdateChange.version`. */
  version?: string
}
export interface FieldValue {
  field: FieldPath
  value: Cell
  /** A function of the type catalogue applied to the value. */
  fn?: string
  /** Use the field's default; `value` is ignored and must be null. */
  useDefault?: boolean
}

const fieldValueIssues = (v: unknown, path: string, issues: Issue[], seen: Set<string>): void => {
  if (v === null || typeof v !== 'object') return void issues.push({ path, message: 'must be an object' })
  const fv = v as Partial<FieldValue>
  if (!isFieldPath(fv.field))
    issues.push({ path: `${path}.field`, message: 'must be a non-empty list of names' })
  else {
    const key = JSON.stringify(fv.field)
    if (seen.has(key)) issues.push({ path: `${path}.field`, message: 'is set twice in one change' })
    seen.add(key)
  }
  if (!('value' in fv) || !isCell(fv.value))
    issues.push({ path: `${path}.value`, message: 'must be a cell value' })
  if (fv.fn !== undefined && (typeof fv.fn !== 'string' || fv.fn === '')) {
    issues.push({ path: `${path}.fn`, message: 'must name a function' })
  }
  if (fv.useDefault !== undefined && typeof fv.useDefault !== 'boolean') {
    issues.push({ path: `${path}.useDefault`, message: 'must be true or false' })
  }
  if (fv.useDefault === true && (fv.fn !== undefined || (fv.value ?? null) !== null)) {
    issues.push({ path, message: 'the default cannot be combined with a value or a function' })
  }
}

const idIssue = (id: unknown, path: string, issues: Issue[]): void => {
  if (typeof id !== 'string' || id === '')
    issues.push({ path: `${path}.id`, message: 'must be a record identity' })
}

/** What is wrong with a value received as a change set; empty when it is well formed. */
export function changeSetIssues(value: unknown): Issue[] {
  const issues: Issue[] = []
  if (value === null || typeof value !== 'object')
    return [{ path: '(change set)', message: 'must be an object' }]
  const cs = value as Partial<ChangeSet>
  if (!isObjectRef(cs.container)) issues.push({ path: 'container', message: 'must be an object reference' })
  else if (cs.container.path.length === 0)
    issues.push({ path: 'container', message: 'must name a record container' })
  if (!Array.isArray(cs.changes)) return [...issues, { path: 'changes', message: 'must be a list' }]
  cs.changes.forEach((c: unknown, i) => {
    const path = `changes[${i}]`
    if (c === null || typeof c !== 'object') return void issues.push({ path, message: 'must be an object' })
    const change = c as {
      explicitIdentity?: unknown
      version?: unknown
      op?: unknown
      id?: unknown
      values?: unknown
      set?: unknown
      unset?: unknown
      record?: unknown
    }
    const seen = new Set<string>()
    if (
      change.explicitIdentity !== undefined &&
      (change.op !== 'insert' || typeof change.explicitIdentity !== 'boolean')
    )
      issues.push({ path: `${path}.explicitIdentity`, message: 'must be true or false, on an insert' })
    if (
      change.version !== undefined &&
      ((change.op !== 'update' && change.op !== 'delete') ||
        typeof change.version !== 'string' ||
        change.version === '')
    )
      issues.push({ path: `${path}.version`, message: 'must be a record version, on an update or a delete' })
    switch (change.op) {
      case 'insert':
        if (!Array.isArray(change.values)) issues.push({ path: `${path}.values`, message: 'must be a list' })
        else
          change.values.forEach((v: unknown, j: number) =>
            fieldValueIssues(v, `${path}.values[${j}]`, issues, seen),
          )
        break
      case 'update': {
        idIssue(change.id, path, issues)
        if (!Array.isArray(change.set)) issues.push({ path: `${path}.set`, message: 'must be a list' })
        else
          change.set.forEach((v: unknown, j: number) =>
            fieldValueIssues(v, `${path}.set[${j}]`, issues, seen),
          )
        const unset = change.unset
        if (unset !== undefined) {
          if (!Array.isArray(unset) || !unset.every(isFieldPath)) {
            issues.push({ path: `${path}.unset`, message: 'must be a list of field paths' })
          } else {
            for (const f of unset) {
              if (seen.has(JSON.stringify(f)))
                issues.push({ path: `${path}.unset`, message: 'a field is both set and unset' })
            }
          }
        }
        if (
          Array.isArray(change.set) &&
          change.set.length === 0 &&
          (unset === undefined || (Array.isArray(unset) && unset.length === 0))
        ) {
          issues.push({ path, message: 'changes nothing' })
        }
        break
      }
      case 'replace':
        idIssue(change.id, path, issues)
        if (!isCellMap(change.record))
          issues.push({ path: `${path}.record`, message: 'must be a map of cell values' })
        break
      case 'delete':
        idIssue(change.id, path, issues)
        break
      default:
        issues.push({ path: `${path}.op`, message: 'must be insert, update, replace or delete' })
    }
  })
  return issues
}

/**
 * The capabilities a change set needs from the connection, so the app can refuse it before the
 * engine sees it: `edit.rows` always; `edit.unset`, `edit.replace`, `edit.explicitIdentity` and
 * `edit.version` when those forms are used.
 */
export function changeSetRequires(cs: ChangeSet): CapabilityKey[] {
  const out = new Set<CapabilityKey>(['edit.rows'])
  for (const c of cs.changes) {
    if (c.op === 'replace') out.add('edit.replace')
    if (c.op === 'update' && c.unset !== undefined && c.unset.length > 0) out.add('edit.unset')
    if (c.op === 'insert' && c.explicitIdentity === true) out.add('edit.explicitIdentity')
    if ((c.op === 'update' || c.op === 'delete') && c.version !== undefined) out.add('edit.version')
  }
  return [...out]
}
