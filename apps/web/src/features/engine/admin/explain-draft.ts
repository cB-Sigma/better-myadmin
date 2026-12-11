/** The statement the query page hands to the plan page when its Explain link is used. */
let draft: string | null = null

export const explainDraft = {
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
