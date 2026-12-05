/**
 * A small YAML writer for the documents this package builds: maps, lists, strings and booleans.
 * It writes the JSON data model in block style, so a YAML 1.1 or 1.2 parser reads back exactly the
 * value JSON.stringify would have written.
 */
export type YamlValue = string | boolean | YamlValue[] | { [key: string]: YamlValue }

/** Words a YAML 1.1 parser reads as something other than a string. */
const NOT_PLAIN = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n'])
/** Letters, digits, `_`, `.`, `-` and single spaces between them, starting with a letter or `_`. */
const PLAIN = /^[A-Za-z_][A-Za-z0-9_.-]*(?: [A-Za-z0-9_.-]+)*$/

/** One line of printable characters (no control character, line separator or byte order mark). */
const PRINTABLE = /^[\u0020-\u007e\u00a0-\u2027\u202a-\ud7ff\ue000-\ufefe\uff00-\ufffd]*$/

/**
 * A string as a YAML scalar: plain when it cannot be read as anything else, otherwise double-quoted
 * with the escapes YAML shares with JSON (line breaks and other control characters are escaped).
 * Text with quotes or backslashes and nothing to escape is single-quoted instead.
 */
export function yamlString(s: string): string {
  if (PLAIN.test(s) && !NOT_PLAIN.has(s.toLowerCase())) return s
  // a printable line holding quotes or backslashes reads better between single quotes
  if (/["\\]/.test(s) && PRINTABLE.test(s)) return `'${s.replace(/'/g, "''")}'`
  return JSON.stringify(s).replace(
    // DEL, the C1 controls (NEL among them), the Unicode line separators and the byte order mark
    /[\u007f-\u009f\u2028\u2029\ufeff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

const scalar = (v: string | boolean) => (typeof v === 'string' ? yamlString(v) : v ? 'true' : 'false')
const isScalar = (v: YamlValue): v is string | boolean => typeof v === 'string' || typeof v === 'boolean'
/** A list of strings is written on one line: `[a, b]`. */
const flow = (v: YamlValue[]) => `[${(v as string[]).map(yamlString).join(', ')}]`
const isFlow = (v: YamlValue): v is YamlValue[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

function* lines(v: YamlValue, indent: string): Generator<string> {
  if (Array.isArray(v)) {
    for (const item of v) {
      if (isScalar(item)) yield `${indent}- ${scalar(item)}`
      else if (isFlow(item)) yield `${indent}- ${flow(item)}`
      else {
        // the first line of the item follows the dash
        let first = true
        for (const line of lines(item, `${indent}  `)) {
          yield first ? `${indent}- ${line.slice(indent.length + 2)}` : line
          first = false
        }
      }
    }
    return
  }
  if (isScalar(v)) {
    yield `${indent}${scalar(v)}`
    return
  }
  for (const [key, value] of Object.entries(v)) {
    const k = yamlString(key)
    if (isScalar(value)) yield `${indent}${k}: ${scalar(value)}`
    else if (isFlow(value)) yield `${indent}${k}: ${flow(value)}`
    else if (Array.isArray(value)) {
      // a list under a key keeps the key's indentation, as the Ossie examples write it
      yield `${indent}${k}:`
      yield* lines(value, `${indent}  `)
    } else if (Object.keys(value).length === 0) yield `${indent}${k}: {}`
    else {
      yield `${indent}${k}:`
      yield* lines(value, `${indent}  `)
    }
  }
}

/** The document, ending with a line break. `comment`: lines written before it, each after `# `. */
export function toYaml(doc: { [key: string]: YamlValue }, comment: string[] = []): string {
  return [...comment.map((c) => (c === '' ? '#' : `# ${c}`)), ...lines(doc, '')].join('\n').concat('\n')
}
