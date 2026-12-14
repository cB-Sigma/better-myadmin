import { optionReader } from '@bettermyadmin/engine-api'
import { SqliteEngineError } from './errors.ts'

/** Options of the ports as cells by name, read with this engine's error ("invalid-value"). */
export const options = optionReader((what) => {
  throw new SqliteEngineError('invalid-value', what)
})
