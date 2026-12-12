import { z } from 'zod'

/** Error codes of the JSON error envelope (docs/architecture/04-backend-architecture.md#error-model). */
export const ErrorCode = z.enum([
  'MYSQL_ERROR',
  /** An error of a database engine other than MySQL's own envelope: `engine` and `kind` say which. */
  'ENGINE_ERROR',
  /** The server's engine, or this connection, does not have the feature that was asked for. */
  'UNSUPPORTED',
  'VALIDATION',
  'AUTH_REQUIRED',
  'AUTH_EXPIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  /**
   * A console tab's session was ended while it was idle and its open transaction rolled back
   * (`transactionRolledBack`). Sent once, to the tab's next request; the one after starts anew.
   */
  'CONSOLE_EXPIRED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_SERVER',
  'FEATURE_DISABLED',
  'CSRF',
  'INTERNAL',
])
export type ErrorCode = z.infer<typeof ErrorCode>

export const ErrorEnvelope = z.object({
  error: z.object({
    code: ErrorCode,
    message: z.string(),
    errno: z.number().int().optional(),
    sqlstate: z.string().optional(),
    docUrl: z.string().optional(),
    sql: z.string().optional(),
    statementIndex: z.number().int().optional(),
    issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
    // ENGINE_ERROR (EngineError of packages/engine-api): the engine, the neutral class of the error,
    // what the server adds to its message, and the zero-based offset of the error in `sql`
    transactionRolledBack: z.boolean().optional(),
    // of a console tab whose connection is gone (EngineExecuteResponse has the same two)
    sessionLost: z.boolean().optional(),
    transactionLost: z.boolean().optional(),
    engine: z.string().optional(),
    kind: z.string().optional(),
    detail: z.string().optional(),
    hint: z.string().optional(),
    position: z.number().int().optional(),
    /** The 1-based line of the error in the unit that ran, for an engine whose server names a line. */
    line: z.number().int().optional(),
    // UNSUPPORTED: the capability or the port that is missing
    capability: z.string().optional(),
    // FORBIDDEN of a login an engine-neutral server refused: the server's message without the code
    serverMessage: z.string().optional(),
    // AUTH_REQUIRED for a signon server without a session: where the browser signs on to it.
    // With `returnParam` the page takes the address to come back to (a path on this host) in that
    // query parameter; null: another application's login page, which takes none.
    signon: z.object({ url: z.string(), returnParam: z.string().nullable() }).optional(),
  }),
})
export type ErrorEnvelope = z.infer<typeof ErrorEnvelope>

/**
 * A cell value as it travels over the wire. Never a JS number: numeric and temporal values are
 * the exact text the server sent (docs/architecture/06-data-and-metadata-model.md#numeric-and-value-fidelity).
 * Binary values (charset 63 strings/blobs, BIT, GEOMETRY) are base64 with their byte length.
 */
export const Cell = z.union([z.null(), z.string(), z.object({ b64: z.string(), bytes: z.number().int() })])
export type Cell = z.infer<typeof Cell>

export { CSRF_COOKIE, CSRF_HEADER, QUERY_HEADER, SESSION_COOKIE, USER_ERRORS_HEADER } from './constants.ts'

/**
 * ErrorHandler::addUserError raised while connecting (DatabaseInterface::postConnect / setCollation),
 * sent with the response in the USER_ERRORS_HEADER header (constants.ts) (URI-encoded JSON) and shown above the page.
 */
export type UserError =
  | { kind: 'timezone'; timeZone: string; server: number }
  | { kind: 'collation'; server: number }
  /** ExternalTransformationsPlugin's E_USER_DEPRECATED: the options field holds command-line options */
  | { kind: 'external-options' }
