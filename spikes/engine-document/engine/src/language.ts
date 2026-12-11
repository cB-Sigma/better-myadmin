import type { ContainerDescription, Filter, ObjectRef } from '@bettermyadmin/engine-api'
import type { RewriteOptions, Session, SplitStatement, StatementInfo } from '@bettermyadmin/engine-api/server'
import { parseCommand } from './connector.ts'
import type { Ejson } from './ejson.ts'
import { compileFilter } from './filter.ts'
import type { CollectionSchema } from './schema.ts'

/**
 * What the console needs of the command language: the members of `SqlLanguagePort` that mean
 * something without SQL. The engine cannot register it: the only language port of the API is
 * `sqlLanguage`, whose other members (quoting, qualifying) have no meaning here (see the findings).
 */
export interface CommandLanguagePort {
  split(text: string, s: Session): SplitStatement[]
  classify(statement: string, s: Session): StatementInfo
  rewrite(statement: string, opts: RewriteOptions, s: Session): string | null
  /** A filter tree as the text of a query document. */
  compileFilter(filter: Filter, container: ContainerDescription, s: Session): Promise<string>
}

const READS = new Set([
  'find',
  'aggregate',
  'count',
  'distinct',
  'listCollections',
  'listIndexes',
  'listDatabases',
  'collStats',
  'dbStats',
  'explain',
  'ping',
  'buildInfo',
  'hello',
  'serverStatus',
  'currentOp',
  'usersInfo',
  'rolesInfo',
  'connectionStatus',
  'getParameter',
])
const DATA = new Set(['insert', 'update', 'delete', 'findAndModify', 'bulkWrite'])
const STRUCTURE = new Set([
  'create',
  'drop',
  'dropDatabase',
  'createIndexes',
  'dropIndexes',
  'collMod',
  'renameCollection',
  'createUser',
  'dropUser',
  'updateUser',
  'createRole',
  'dropRole',
  'grantRolesToUser',
  'revokeRolesFromUser',
])

/** Whether a pipeline writes: its last stage is $out or $merge. */
const writes = (pipeline: Ejson | undefined): boolean => {
  if (!Array.isArray(pipeline) || pipeline.length === 0) return false
  const last = pipeline[pipeline.length - 1]
  return (
    last !== null && typeof last === 'object' && !Array.isArray(last) && ('$out' in last || '$merge' in last)
  )
}

export function createCommandLanguage(serverIndex: (s: Session) => number): CommandLanguagePort {
  return {
    /** A script is a sequence of JSON documents: each top-level object is one command. */
    split(text) {
      const out: SplitStatement[] = []
      let depth = 0
      let start = -1
      let inString = false
      for (let i = 0; i < text.length; i++) {
        const ch = text[i] as string
        if (inString) {
          if (ch === '\\') i++
          else if (ch === '"') inString = false
          continue
        }
        if (ch === '"') inString = true
        else if (ch === '{' || ch === '[') {
          if (depth === 0) start = i
          depth++
        } else if (ch === '}' || ch === ']') {
          depth--
          if (depth === 0 && start >= 0) {
            out.push({ text: text.slice(start, i + 1), start, end: i + 1 })
            start = -1
          }
        }
      }
      // what does not close is kept as one statement, so its syntax error is reported where it is
      if (start >= 0)
        out.push({
          text: text.slice(start).trimEnd(),
          start,
          end: start + text.slice(start).trimEnd().length,
        })
      return out
    },

    classify(statement, s) {
      let command: Record<string, Ejson>
      try {
        command = parseCommand(statement)
      } catch {
        return {
          type: '',
          returnsRows: false,
          pageable: false,
          effect: 'other',
          standalone: false,
          switchesTo: null,
          reloads: false,
          target: null,
        }
      }
      const name = Object.keys(command)[0] as string
      const target = command[name]
      const pipelineWrites = name === 'aggregate' && writes(command.pipeline)
      const effect =
        DATA.has(name) || pipelineWrites
          ? 'data'
          : STRUCTURE.has(name)
            ? 'structure'
            : READS.has(name)
              ? 'read'
              : 'other'
      const db = s.scope.level === 'namespace' ? s.scope.path[0]?.name : undefined
      const ref: ObjectRef | null =
        typeof target === 'string' &&
        db !== undefined &&
        (name === 'find' || name === 'aggregate' || DATA.has(name))
          ? {
              server: serverIndex(s),
              path: [
                { kind: 'database', name: db },
                { kind: 'collection', name: target },
              ],
            }
          : null
      return {
        // the command's name as it is written: commands are case-sensitive, 'FIND' is not a command
        type: name,
        returnsRows: name === 'find' || name === 'aggregate' || name.startsWith('list'),
        pageable: name === 'find' || (name === 'aggregate' && !pipelineWrites),
        effect,
        standalone: false,
        switchesTo: null,
        reloads: STRUCTURE.has(name),
        target: ref,
        native: { command: name },
      }
    },

    rewrite(statement, opts) {
      if (opts.limit === undefined && opts.orderBy === undefined) return statement
      let command: Record<string, Ejson>
      try {
        command = parseCommand(statement)
      } catch {
        return null
      }
      const name = Object.keys(command)[0]
      const sort =
        opts.orderBy === undefined
          ? undefined
          : Object.fromEntries(
              opts.orderBy.map((o) => [o.column, { $numberInt: o.dir === 'asc' ? '1' : '-1' }]),
            )
      const int = (n: number): Ejson => ({ $numberInt: String(n) })
      if (name === 'find') {
        // a limit the command already has is kept when it is smaller
        const own =
          typeof command.limit === 'object' || typeof command.limit === 'number'
            ? Number((command.limit as { $numberInt?: string }).$numberInt ?? command.limit)
            : 0
        const limit = opts.limit === undefined ? undefined : own > 0 ? Math.min(own, opts.limit) : opts.limit
        return JSON.stringify({
          ...command,
          ...(sort ? { sort } : {}),
          ...(limit !== undefined ? { limit: int(limit), skip: int(opts.offset ?? 0) } : {}),
        })
      }
      if (name === 'aggregate' && Array.isArray(command.pipeline) && !writes(command.pipeline)) {
        const stages: Ejson[] = [...command.pipeline]
        if (sort) stages.push({ $sort: sort })
        if (opts.limit !== undefined) {
          if ((opts.offset ?? 0) > 0) stages.push({ $skip: int(opts.offset ?? 0) })
          stages.push({ $limit: int(opts.limit) })
        }
        return JSON.stringify({ ...command, pipeline: stages })
      }
      return null
    },

    async compileFilter(filter, container) {
      // the port hands a description, not a schema: enough of one is rebuilt from it
      const schema: CollectionSchema = {
        kind: container.kind === 'view' ? 'view' : 'collection',
        provenance: container.provenance,
        closed: container.native?.closed === true,
        fields: container.fields.map((f) => ({
          path: f.path,
          type: f.nativeType,
          nullable: f.nullable,
          comment: f.comment,
          native: f.native,
        })),
        declared: new Set(
          container.fields.filter((f) => f.path.length === 1).map((f) => f.path[0] as string),
        ),
        validator: null,
      }
      return JSON.stringify(compileFilter(filter, schema))
    },
  }
}
