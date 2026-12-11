import type { Cell, ObjectRef, PropertySpec } from '@bettermyadmin/engine-api'
import type { ObjectKindSpec, ObjectProperties, ObjectSummary } from '@bettermyadmin/engine-api/server'
import { cleanRows, recordsCell, rowsOf } from '../designer/plan.ts'
import { type Values, cleanValues, defaultValues, fieldsFor } from './forms.tsx'

/** The reference a new object of a kind will have below its parent. */
export const childRef = (parent: ObjectRef, kind: string, name: string): ObjectRef => ({
  server: parent.server,
  path: [...parent.path, { kind, name }],
})

export const parentOf = (ref: ObjectRef): ObjectRef => ({ server: ref.server, path: ref.path.slice(0, -1) })

/** What the form of an object starts with: its values when it exists, else the defaults. */
export function startValues(
  kind: ObjectKindSpec,
  existing: ObjectProperties | null,
  preset: Values = {},
): Values {
  if (existing === null) return { ...defaultValues(kind.properties, 'create'), ...preset }
  const out: Values = {}
  for (const s of fieldsFor(kind.properties, 'alter')) {
    const v = existing.values[s.name]
    if (v !== undefined) out[s.name] = v
  }
  return out
}

/**
 * The change a filled form asks for. Creating: `before` is null and the ref is the one the object
 * will have. Altering: `before` is what the server said, `after` the same with the form's values
 * over it, so only what the form changed differs (a new name is a rename).
 */
export function buildChange(
  kind: ObjectKindSpec,
  parent: ObjectRef,
  existing: { ref: ObjectRef; properties: ObjectProperties } | null,
  values: Values,
): { ref: ObjectRef; before: ObjectProperties | null; after: ObjectProperties } {
  if (existing === null) {
    const fields = fieldsFor(kind.properties, 'create')
    const clean = cleanValues(fields, values)
    for (const s of fields)
      if (s.item !== undefined && clean[s.name] !== undefined)
        clean[s.name] = recordsCell(cleanRows(s.item, rowsOf(clean[s.name])))
    return {
      // the engine gives a new object the rest of its reference (the arguments of a routine)
      ref: childRef(parent, kind.kind, typeof values.name === 'string' ? values.name : ''),
      before: null,
      after: { kind: kind.kind, values: clean },
    }
  }
  const fields = fieldsFor(kind.properties, 'alter')
  const after: Record<string, Cell> = { ...existing.properties.values }
  for (const s of fields) {
    const v = values[s.name]
    if (v === undefined) continue
    if (s.item !== undefined) {
      // the records of a list (columns): rows nothing was typed into are no records
      after[s.name] = recordsCell(cleanRows(s.item, rowsOf(v)))
      continue
    }
    // an emptied optional field is "none" (a comment taken away), as the server reads a null
    after[s.name] = typeof v === 'string' && v === '' && s.required !== true ? null : v
  }
  return { ref: existing.ref, before: existing.properties, after: { kind: kind.kind, values: after } }
}

/** True when the form differs from what the object has. */
export function hasChanges(existing: ObjectProperties, after: ObjectProperties): boolean {
  // empty text is "none" wherever it stands, in a record of a list too
  const norm = (c: Cell | undefined): Cell => {
    if (c === undefined || c === '' || c === null) return null
    if (typeof c !== 'object') return c
    if ('list' in c) return { list: c.list.map(norm) }
    if ('map' in c) return { map: Object.fromEntries(Object.entries(c.map).map(([k, v]) => [k, norm(v)])) }
    return c
  }
  return Object.keys(after.values).some(
    (k) => JSON.stringify(norm(after.values[k])) !== JSON.stringify(norm(existing.values[k])),
  )
}

/**
 * The columns of a list of objects: the summary's keys in their order, without the name (the first
 * column is the object's label) and without values that are lists; a column nothing has a value
 * for is left out. The heading is the property's label where the kind describes one.
 */
export function listColumns(
  kind: ObjectKindSpec | undefined,
  objects: readonly ObjectSummary[],
): { key: string; label: string }[] {
  const keys: string[] = []
  // what a feature already says (installed) is a badge beside the name, not a column
  const features = new Set(objects.flatMap((o) => o.features))
  for (const o of objects)
    for (const [k, v] of Object.entries(o.summary)) {
      if (k === 'name' || keys.includes(k) || features.has(k)) continue
      if (v === null || (typeof v === 'object' && 'list' in v)) continue
      keys.push(k)
    }
  const labels = new Map<string, string>((kind?.properties ?? []).map((p: PropertySpec) => [p.name, p.label]))
  return keys.map((key) => ({ key, label: labels.get(key) ?? humanize(key) }))
}

/** 'defaultVersion' → 'Default version': a heading for a value the kind does not describe. */
export function humanize(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** The kinds that can be created directly below an object of `parentKind` (null: below the server). */
export function creatableBelow(
  kinds: readonly ObjectKindSpec[],
  parentKind: string | null,
): ObjectKindSpec[] {
  return kinds.filter(
    (k) =>
      k.actions.includes('create') &&
      (parentKind === null ? k.parentKinds.length === 0 : k.parentKinds.includes(parentKind)),
  )
}

/**
 * The kind whose form an object of a catalog kind has: its own, or the one that covers it (a
 * procedure is changed through the form of functions, a domain through the form of types).
 */
export const formKindOf = (
  kinds: readonly ObjectKindSpec[],
  catalogKind: string,
): ObjectKindSpec | undefined =>
  kinds.find((k) => k.kind === catalogKind) ?? kinds.find((k) => k.covers?.includes(catalogKind) === true)

/** The reference the form of an object is asked with: the object's, under the kind that has the form. */
export function formRef(kinds: readonly ObjectKindSpec[], ref: ObjectRef): ObjectRef {
  const leaf = ref.path.at(-1)
  const as = leaf === undefined ? undefined : formKindOf(kinds, leaf.kind)
  if (leaf === undefined || as === undefined || as.kind === leaf.kind) return ref
  return { server: ref.server, path: [...ref.path.slice(0, -1), { kind: as.kind, name: leaf.name }] }
}

/** The heading of a list of objects of a kind. */
export const pluralOf = (kind: ObjectKindSpec): string => kind.labelPlural ?? kind.label

/** True when the form of a kind has a list of records (the columns of a table): it wants a page. */
export const hasRecords = (kind: ObjectKindSpec): boolean => kind.properties.some((p) => p.item !== undefined)
