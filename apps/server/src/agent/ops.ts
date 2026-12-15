/**
 * What the agent API does on one server, whichever engine it is (docs/features/16-agent-api.md):
 * the routes and the MCP tools call these operations and read the profile to know which of them,
 * and which of their arguments, the server has. Two things implement it: the MySQL page service
 * (`service.ts`) and the service over the engine interface (`neutral.ts`).
 */

/** What an agent can ask of this server: decides the tool list, the arguments and the routes. */
export interface AgentProfile {
  /** The engine's name as people write it: 'MySQL', 'PostgreSQL'. For descriptions only. */
  label: string
  /** The account is a database user, whose privileges decide; false: a person, by the server's own rules. */
  accounts: boolean
  /** Tables are in schemas inside a database: `list_schemas`, and a `schema` argument. */
  schemas: boolean
  /**
   * `query` and `explain` take a schema that names without one are looked up in first. False on a
   * server with schemas where that lookup is the account's own and no request can set it.
   */
  querySchema: boolean
  /** `query` takes `read_only`: the server refuses whatever the statement would change. */
  readOnly: boolean
  /** `explain` exists. */
  explain: boolean
  /** `explain` can run the statement and report what happened. */
  analyze: boolean
  /** The record container kinds `list_tables` names in `type`. */
  kinds: readonly string[]
  /**
   * The kinds of object a database holds beside those (routines, sequences, types, events), as
   * this connection has them: what `list_objects` lists. Empty: the server has none, and no
   * `list_objects`.
   */
  objectKinds: readonly string[]
  /** `get_definition` exists: the server writes the statements that make an object. */
  definitions: boolean
}

/** A cell: text, a number kept as text (exact), null, bytes that are not text, or a structured value. */
export type AgentValue = string | null | { base64: string } | { [key: string]: unknown }

export interface QueryInput {
  sql: string
  db?: string | undefined
  schema?: string | undefined
  maxRows?: number | undefined
  readOnly?: boolean | undefined
}

export interface ExplainInput {
  sql: string
  db?: string | undefined
  schema?: string | undefined
  analyze?: boolean | undefined
}

export interface AgentOps {
  readonly profile: AgentProfile
  /**
   * The MCP tools and instructions of a service that words its own (the MySQL page service keeps
   * the ones it always had). Absent: they are made from the profile.
   */
  readonly mcp?: { tools: readonly unknown[]; instructions: string }
  listDatabases(): Promise<string[]>
  /** With `profile.schemas`. */
  listSchemas(db: string): Promise<unknown[]>
  /** `schema` absent on a server with schemas: the tables of every schema the account sees. */
  listTables(db: string, schema?: string): Promise<{ tables: unknown[]; truncated?: boolean }>
  describeTable(db: string, table: string, schema?: string): Promise<unknown>
  /** With `profile.objectKinds`. `kind` absent: every kind of them. */
  listObjects(
    db: string,
    schema?: string,
    kind?: string,
  ): Promise<{ objects: unknown[]; truncated?: boolean }>
  /** With `profile.definitions`. `kind`: one of `profile.kinds` and `profile.objectKinds`. */
  definition(db: string, kind: string, name: string, schema?: string): Promise<unknown>
  query(input: QueryInput): Promise<{ statements: unknown[] }>
  /** With `profile.explain`. */
  explain(input: ExplainInput): Promise<unknown>
}

export const AGENT_MAX_ROWS = 10_000
