import { type Cell, type PropertySpec, optionFlag, optionReader } from '@bettermyadmin/engine-api'
import { PgEngineError } from './errors.ts'

/**
 * Option values that arrive as cells by name, read into the typed options of this package
 * (`optionReader` of the engine interface, with this engine's error).
 */
const reader = optionReader((what) => {
  throw new PgEngineError('other', what)
})

export const cellBoolean = (name: string, cell: Cell): boolean => reader.cellBoolean(name, cell)
export const optionText = (name: string, cell: Cell): string => reader.optionText(name, cell)
export const readOptions = (
  specs: readonly PropertySpec[],
  given: Readonly<Record<string, Cell>> | undefined,
): Record<string, boolean | number | string | string[]> => reader.readOptions(specs, given)
export const flag = optionFlag
