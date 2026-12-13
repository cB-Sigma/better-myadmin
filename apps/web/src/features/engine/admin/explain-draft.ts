/** The statement the query page hands to the plan page when its Explain link is used. */
let draft: string | null = null

export const explainDraft = {
  set(text: string): void {
    draft = text
  },
  /** The statement handed over, left in place: a render React throws away must not lose it. */
  peek(): string | null {
    return draft
  },
  /** Forgets the statement once the page that shows it is on the screen (unless another came since). */
  drop(text: string | null): void {
    if (draft === text) draft = null
  },
}
