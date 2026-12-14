import type { Cell } from './cell.ts'
import type { PropertySpec } from './model.ts'

/**
 * Option values that arrive as cells by name (the neutral ports take `Record<string, Cell>` for the
 * fields a port described as `PropertySpec`s), read into the typed options of an engine. A name
 * that was not offered, or a value of the wrong form, is refused with the engine's own error.
 */
export function optionReader(refuse: (what: string) => never) {
  function cellBoolean(name: string, cell: Cell): boolean {
    if (cell === 'true' || cell === 't' || cell === 'on' || cell === '1') return true
    if (cell === 'false' || cell === 'f' || cell === 'off' || cell === '0') return false
    return refuse(`The option "${name}" is true or false`)
  }

  function optionText(name: string, cell: Cell): string {
    return typeof cell === 'string' ? cell : refuse(`The option "${name}" is text`)
  }

  function cellInteger(name: string, cell: Cell): number {
    if (typeof cell === 'string' && /^-?\d{1,15}$/.test(cell)) return Number(cell)
    return refuse(`The option "${name}" is a whole number`)
  }

  function cellList(name: string, cell: Cell): string[] {
    if (typeof cell === 'object' && cell !== null && 'list' in cell) {
      const items = (cell as { list: readonly Cell[] }).list
      if (items.every((i) => typeof i === 'string')) return items as string[]
    }
    return refuse(`The option "${name}" is a list of names`)
  }

  /**
   * The values of `specs` found in `given`, by name, as JavaScript values: booleans for 'boolean',
   * numbers for 'integer', a list for 'multiselect' and 'list', text otherwise (a 'select' value must
   * be one of its options). A null cell is "not given".
   */
  function readOptions(
    specs: readonly PropertySpec[],
    given: Readonly<Record<string, Cell>> | undefined,
  ): Record<string, boolean | number | string | string[]> {
    const out: Record<string, boolean | number | string | string[]> = {}
    if (given === undefined) return out
    const byName = new Map(specs.map((s) => [s.name, s]))
    for (const [name, cell] of Object.entries(given)) {
      const spec = byName.get(name)
      if (spec === undefined) return refuse(`There is no option "${name}" here`)
      if (cell === null) continue
      switch (spec.type) {
        case 'boolean':
          out[name] = cellBoolean(name, cell)
          break
        case 'integer':
          out[name] = cellInteger(name, cell)
          break
        case 'multiselect':
        case 'list': {
          const items = cellList(name, cell)
          if (spec.type === 'multiselect' && spec.options !== undefined) {
            const allowed = new Set(spec.options.map((o) => o.value))
            for (const i of items)
              if (!allowed.has(i)) refuse(`"${i}" is not a value of the option "${name}"`)
          }
          out[name] = items
          break
        }
        case 'select': {
          const v = optionText(name, cell)
          if (spec.options !== undefined && !spec.options.some((o) => o.value === v)) {
            refuse(`"${v}" is not a value of the option "${name}"`)
          }
          out[name] = v
          break
        }
        default:
          out[name] = optionText(name, cell)
      }
    }
    return out
  }
  return { cellBoolean, optionText, cellInteger, cellList, readOptions }
}

/** A boolean option of a port's `PropertySpec` list. */
export const optionFlag = (name: string, label: string, extra: Partial<PropertySpec> = {}): PropertySpec => ({
  name,
  label,
  type: 'boolean',
  ...extra,
})

/** The values of a form of a port (`Record<string, Cell>` by field name). */
export type FormValues = Readonly<Record<string, Cell>>

/** A list of records as one cell, the form a port's `values` give a repeated group of fields. */
export const listOf = (rows: readonly Record<string, Cell>[]): Cell => ({
  list: rows.map((map) => ({ map })),
})

/**
 * Fields of a form read with the engine's own refusal: `text` is a field that is not blank (as
 * written, or trimmed with `trim`), `need` one that must be there, `yes` a tick box, `items` a
 * repeated group of fields.
 */
export function formReader(refuse: (message: string) => never, opts: { trim?: boolean } = {}) {
  const text = (v: FormValues, name: string): string | null => {
    const c = v[name]
    if (typeof c !== 'string' || c.trim() === '') return null
    return opts.trim === true ? c.trim() : c
  }
  const need = (v: FormValues, name: string, label: string): string =>
    text(v, name) ?? refuse(`${label} is required`)
  const yes = (v: FormValues, name: string): boolean => v[name] === 'true'
  const items = (v: FormValues, name: string): FormValues[] => {
    const c = v[name]
    if (c === null || c === undefined) return []
    if (typeof c !== 'object' || !('list' in c)) return refuse(`"${name}" is a list`)
    return c.list.map((i) =>
      i !== null && typeof i === 'object' && 'map' in i ? i.map : refuse(`"${name}" is a list of records`),
    )
  }
  return { text, need, yes, items }
}
