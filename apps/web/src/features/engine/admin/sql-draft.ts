/** A statement another page hands to the query page (a statement of an import that failed). */
let draft: string | null = null

export const sqlDraft = {
  set(text: string): void {
    draft = text
  },
  /** The statement handed over, once. */
  take(): string | null {
    const text = draft
    draft = null
    return text
  },
}
