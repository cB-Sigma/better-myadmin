/**
 * A statement another part of the app hands to the query page: a statement of an import that
 * failed (shown for the user to run), or what was typed in the console drawer (run on arrival).
 */
export interface SqlDraft {
  text: string
  /** Run it once the query page has it; without, it is only put in the editor. */
  run: boolean
}

let draft: SqlDraft | null = null

/** Sent to a query page that is already open: it takes the draft that was just set. */
export const SQL_DRAFT_EVENT = 'bma:engine-sql-draft'

/** Sent by the query page after a script ran: the console drawer shows how it ended. */
export const SQL_RAN_EVENT = 'bma:engine-sql-ran'
export interface SqlRan {
  server: number
  database: string | null
  text: string
  failed: boolean
}

export const sqlDraft = {
  set(text: string, opts: { run?: boolean } = {}): void {
    draft = { text, run: opts.run === true }
  },
  /** The statement handed over, once. */
  take(): string | null {
    return sqlDraft.takeDraft()?.text ?? null
  },
  /** The same with what is to be done with it. */
  takeDraft(): SqlDraft | null {
    const d = draft
    draft = null
    return d
  },
  /** The draft, left in place: read while rendering, as a render React throws away must not lose it. */
  peekDraft(): SqlDraft | null {
    return draft
  },
  /** Forgets a draft once the page that shows it is on the screen (unless another came since). */
  drop(d: SqlDraft | null): void {
    if (d !== null && draft === d) draft = null
  },
}
