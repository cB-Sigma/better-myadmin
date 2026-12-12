import { closing, lossless, splitTop } from './sqltext.ts'

/**
 * A function or procedure as parts a form can offer, read from and written to the statement
 * PostgreSQL prints for it (pg_get_functiondef). What the form has no field for (SET, TRANSFORM) is
 * kept as written in `other`; the body is kept whole. A window function stays text.
 */
export interface RoutineArgument {
  mode: '' | 'in' | 'out' | 'inout' | 'variadic'
  name: string
  type: string
  default: string
}
export type RoutineParts = {
  variety: 'function' | 'procedure'
  /** The name as the statement writes it (schema.name). */
  name: string
  args: RoutineArgument[]
  /** What follows RETURNS; empty for a procedure. */
  returns: string
  language: string
  volatility: '' | 'immutable' | 'stable'
  parallel: '' | 'safe' | 'restricted'
  leakproof: boolean
  strict: boolean
  securityDefiner: boolean
  /** COST, ROWS and SUPPORT, as written after the attributes above. */
  cost: string
  /** Attributes the form has no field for (SET, TRANSFORM), one per line, as written. */
  other: string
  /** The dollar-quote tag of the body, with its dollars; empty when the body is not such a string. */
  tag: string
  /** The body: the text between the dollar quotes, or everything from AS / BEGIN ATOMIC / RETURN on. */
  body: string
}

export const blankRoutine = (name: string, variety: RoutineParts['variety'] = 'function'): RoutineParts => ({
  variety,
  name,
  args: [],
  returns: variety === 'function' ? 'integer' : '',
  language: 'sql',
  volatility: '',
  parallel: '',
  leakproof: false,
  strict: false,
  securityDefiner: false,
  cost: '',
  other: '',
  tag: variety === 'function' ? '$function$' : '$procedure$',
  body: ' SELECT 1 ',
})

export const composeArgument = (a: RoutineArgument): string =>
  `${a.mode !== '' ? `${a.mode.toUpperCase()} ` : ''}${a.name !== '' ? `${a.name} ` : ''}${a.type}${
    a.default.trim() !== '' ? ` DEFAULT ${a.default.trim()}` : ''
  }`

export function composeRoutine(p: RoutineParts): string {
  const attrs = [
    p.volatility.toUpperCase(),
    p.parallel !== '' ? `PARALLEL ${p.parallel.toUpperCase()}` : '',
    p.leakproof ? 'LEAKPROOF' : '',
    p.strict ? 'STRICT' : '',
    p.securityDefiner ? 'SECURITY DEFINER' : '',
    p.cost.trim(),
  ]
    .filter((x) => x !== '')
    .join(' ')
  const lines = [
    `CREATE OR REPLACE ${p.variety.toUpperCase()} ${p.name}(${p.args.map(composeArgument).join(', ')})`,
    ...(p.variety === 'function' && p.returns.trim() !== '' ? [` RETURNS ${p.returns.trim()}`] : []),
    ` LANGUAGE ${p.language.trim()}`,
    ...(attrs !== '' ? [` ${attrs}`] : []),
    ...p.other
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '')
      .map((l) => ` ${l}`),
    p.tag !== '' ? `AS ${p.tag}${p.body}${p.tag}` : p.body,
  ]
  return `${lines.join('\n')}\n`
}

const MODES = /^(IN|OUT|INOUT|VARIADIC)\s+/
function readArgument(text: string): RoutineArgument | null {
  let rest = text.trim()
  const mode = MODES.exec(rest)
  if (mode !== null) rest = rest.slice(mode[0].length)
  let def = ''
  const at = / DEFAULT /.exec(rest)
  if (at !== null) {
    def = rest.slice(at.index + ' DEFAULT '.length)
    rest = rest.slice(0, at.index)
  }
  // the first word is the name when a type follows it; a quoted name may hold spaces
  const quoted = /^"(?:[^"]|"")*"/.exec(rest)?.[0]
  const first = quoted ?? /^\S+/.exec(rest)?.[0] ?? ''
  const after = rest.slice(first.length).trim()
  if (first === '') return null
  return after === ''
    ? {
        mode: (mode?.[1] ?? '').toLowerCase() as RoutineArgument['mode'],
        name: '',
        type: first,
        default: def,
      }
    : {
        mode: (mode?.[1] ?? '').toLowerCase() as RoutineArgument['mode'],
        name: first,
        type: after,
        default: def,
      }
}

function read(def: string): RoutineParts | null {
  const head = /^CREATE OR REPLACE (FUNCTION|PROCEDURE) /.exec(def)
  if (head === null) return null
  const open = def.indexOf('(', head[0].length)
  if (open < 0) return null
  const close = closing(def, open)
  if (close < 0) return null
  const args: RoutineArgument[] = []
  for (const a of splitTop(def.slice(open + 1, close - 1))) {
    const arg = readArgument(a)
    if (arg === null) return null
    args.push(arg)
  }
  const lines = def.slice(close).split('\n')
  // the attribute lines stand between the arguments and the body, each indented by one space
  let i = 1
  let returns = ''
  let language = ''
  let volatility: RoutineParts['volatility'] = ''
  let parallel: RoutineParts['parallel'] = ''
  let leakproof = false
  let strict = false
  let securityDefiner = false
  let cost = ''
  const other: string[] = []
  if ((lines[0] ?? '').trim() !== '') return null
  for (; i < lines.length; i++) {
    const line = lines[i] as string
    if (!line.startsWith(' ') || line.startsWith(' RETURN ') || line.trim() === '') break
    const l = line.trim()
    if (l.startsWith('RETURNS ')) returns = l.slice('RETURNS '.length)
    else if (l.startsWith('LANGUAGE ')) language = l.slice('LANGUAGE '.length)
    else if (/^(IMMUTABLE|STABLE|PARALLEL|LEAKPROOF|STRICT|SECURITY DEFINER|COST|ROWS|SUPPORT)\b/.test(l)) {
      let rest = l
      const word = (re: RegExp): boolean => {
        const hit = re.exec(rest)
        if (hit === null) return false
        rest = rest.slice(hit[0].length).trim()
        return true
      }
      if (word(/^IMMUTABLE\b/)) volatility = 'immutable'
      else if (word(/^STABLE\b/)) volatility = 'stable'
      const par = /^PARALLEL (SAFE|RESTRICTED)\b/.exec(rest)
      if (par !== null) {
        parallel = (par[1] as string).toLowerCase() as RoutineParts['parallel']
        rest = rest.slice(par[0].length).trim()
      }
      if (word(/^LEAKPROOF\b/)) leakproof = true
      if (word(/^STRICT\b/)) strict = true
      if (word(/^SECURITY DEFINER\b/)) securityDefiner = true
      // what is left is the planner's numbers; anything else makes the statement differ and stay text
      cost = rest
    } else other.push(l)
  }
  if (language === '') return null
  const tail = lines.slice(i).join('\n').replace(/\n$/, '')
  const quoted = /^AS (\$[A-Za-z_]*\$)/.exec(tail)
  let tag = ''
  let body = tail
  if (quoted !== null) {
    tag = quoted[1] as string
    const start = quoted[0].length
    const end = tail.lastIndexOf(tag)
    if (end < start || tail.slice(end + tag.length).trim() !== '') return null
    body = tail.slice(start, end)
  }
  return {
    variety: (head[1] as string).toLowerCase() as RoutineParts['variety'],
    name: def.slice(head[0].length, open),
    args,
    returns,
    language,
    volatility,
    parallel,
    leakproof,
    strict,
    securityDefiner,
    cost,
    other: other.join('\n'),
    tag,
    body,
  }
}

/** The parts of a statement, or null when the form could not write the same statement back. */
export function parseRoutine(def: string): RoutineParts | null {
  const parts = read(def)
  return parts !== null && lossless(def, composeRoutine(parts)) ? parts : null
}

export const routineComplete = (p: RoutineParts): boolean =>
  p.name.trim() !== '' &&
  p.language.trim() !== '' &&
  p.args.every((a) => a.type.trim() !== '') &&
  (p.variety === 'procedure' ||
    p.returns.trim() !== '' ||
    p.args.some((a) => a.mode === 'out' || a.mode === 'inout'))

/** The arguments a routine is referred to by: the ones it takes, without names' defaults. */
export const routineIdentity = (p: RoutineParts): string =>
  p.args
    .filter((a) => a.mode !== 'out')
    .map((a) => composeArgument({ ...a, default: '' }))
    .join(', ')

/**
 * The arguments a routine is referred to by, read from its statement whatever its layout: the ones
 * it takes (not what it returns through OUT arguments), without their defaults.
 */
export function identityArguments(definition: string): string {
  const open = definition.indexOf('(')
  if (open < 0) return ''
  const end = closing(definition, open)
  if (end < 0) return ''
  return splitTop(definition.slice(open + 1, end - 1))
    .map((a) =>
      a
        .replace(/\s+(DEFAULT\b|=)[\s\S]*$/i, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^IN\s+/i, ''),
    )
    .filter((a) => a !== '')
    .join(', ')
}

/** A routine's name and arguments without the IN that is the default mode: one name for both ways of printing it. */
export const routineKey = (name: string): string =>
  name
    .replace(/([(,]\s*)IN\s+/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim()
