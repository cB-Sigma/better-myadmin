/**
 * What crosses between a connection and its process (worker.ts): requests one at a time, each
 * answered once. The messages are structured clones, so integers travel as BigInt and blobs as
 * bytes. Types only: nothing here exists at run time.
 */
import type { FileSettings } from './files.ts'

/** A value of SQLite by its storage class: NULL, INTEGER, REAL, TEXT, BLOB. */
export type SqlValue = null | bigint | number | string | Uint8Array

export interface OpenOptions {
  settings: FileSettings
  /** The name of the database in the rules; null for a database in memory (a server-wide session). */
  database: string | null
  busyTimeout: number
  foreignKeys: boolean
  doubleQuotedStrings: boolean
}

export type Request =
  | ({ op: 'open' } & OpenOptions)
  | {
      op: 'run'
      sql: string
      params: SqlValue[]
      /**
       * The text is the user's: what reaches outside the database is refused or done by the rules
       * (ATTACH), and the statement must be the whole text.
       */
      user: boolean
      /** Rows of the first answer; the rest is asked for with `more`. */
      batch: number
    }
  | { op: 'more'; batch: number }
  /** Ends the statement that still has rows. */
  | { op: 'stop' }
  | { op: 'close' }

export interface ColumnInfo {
  name: string
  /** Where the value comes from, when it is a column of a table or view: schema, table, column, declared type. */
  schema: string | null
  table: string | null
  column: string | null
  type: string | null
}

export interface OpenReply {
  ok: true
  readOnly: boolean
  /** The path that was opened; '' for a database in memory. */
  file: string
}

export interface RunReply {
  ok: true
  /** With the first answer of a statement. */
  columns?: ColumnInfo[]
  rows: SqlValue[][]
  /** No rows are left; the members below are set. */
  done: boolean
  /** Rows changed, when the statement changed any; null for one that only read. */
  changes: number | null
  lastInsertRowid: bigint | null
  inTransaction: boolean
}

export interface ErrorReply {
  ok: false
  message: string
  /** SQLite's extended result code; null for an error that is not SQLite's. */
  errcode: number | null
  /** What kind of refusal it is when the engine itself refused: by the file rules, or by the guard on statements. */
  refused?: 'not-found' | 'permission' | 'config' | 'invalid'
  inTransaction: boolean
}

export type Reply = OpenReply | RunReply | ErrorReply | { ok: true }
