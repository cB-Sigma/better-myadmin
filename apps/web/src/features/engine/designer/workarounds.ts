import type { Cell } from '@bettermyadmin/engine-api'

/**
 * WORKAROUNDS: what the pages work out themselves because the object-kind descriptions do not say it
 * yet. Each entry names the request that would remove it (docs/architecture/18-multi-engine.md).
 */

/** The arguments of a routine's definition as its reference names them: without their defaults. */
export function identityArguments(definition: string): string {
  const open = definition.indexOf('(')
  if (open < 0) return ''
  let depth = 0
  let quote: string | null = null
  let end = -1
  for (let i = open; i < definition.length; i++) {
    const ch = definition[i]
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) {
      end = i
      break
    }
  }
  if (end < 0) return ''
  const inner = definition.slice(open + 1, end)
  const args: string[] = []
  let cur = ''
  depth = 0
  quote = null
  for (const ch of inner) {
    if (quote !== null) {
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    if (ch === ',' && depth === 0) {
      args.push(cur)
      cur = ''
    } else cur += ch
  }
  if (cur.trim() !== '') args.push(cur)
  return (
    args
      .map((a) =>
        a
          .replace(/\s+(DEFAULT\b|=)[\s\S]*$/i, '')
          .replace(/\s+/g, ' ')
          .trim(),
      )
      // what a routine returns through OUT arguments is no part of its identity
      .filter((a) => a !== '' && !/^OUT\s/i.test(a))
      .join(', ')
  )
}

/**
 * The name a new object's reference has. A routine is referred to by its name and arguments, and
 * the server wants the reference of a new one to carry them, though the form has only the name and
 * the definition. Request: the engine derives the reference of a new object from its properties.
 */
export function newObjectName(kind: string, values: Readonly<Record<string, Cell>>): string {
  const name = typeof values.name === 'string' ? values.name : ''
  if (kind === 'function' && typeof values.definition === 'string')
    return `${name}(${identityArguments(values.definition)})`
  return name
}

/**
 * Kinds the tree names apart that have one form: a procedure is changed through the form of
 * functions. Request: the object kinds name the tree kinds they cover (`ObjectKindSpec.covers`).
 */
const FORM_KIND: Readonly<Record<string, string>> = { procedure: 'function', domain: 'type' }

/** The reference the form of an object is asked with. */
export function formRef<R extends { path: readonly { kind: string; name: string }[] }>(ref: R): R {
  const leaf = ref.path.at(-1)
  const as = leaf === undefined ? undefined : FORM_KIND[leaf.kind]
  if (leaf === undefined || as === undefined) return ref
  return { ...ref, path: [...ref.path.slice(0, -1), { kind: as, name: leaf.name }] }
}

/** A routine's name as either catalogue prints it, without the IN that is the default mode. */
export const routineKey = (name: string): string =>
  name
    .replace(/([(,]\s*)IN\s+/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * The tree and the object kinds do not always print a routine's arguments alike (a procedure's IN
 * arguments carry their mode in one and not in the other). The form is asked with the name the
 * kinds list it under. Request: one way to name a routine in both.
 */
export function matchRoutine<T extends { label: string }>(
  objects: readonly T[],
  name: string,
): T | undefined {
  const key = routineKey(name)
  return objects.find((o) => o.label === name) ?? objects.find((o) => routineKey(o.label) === key)
}
