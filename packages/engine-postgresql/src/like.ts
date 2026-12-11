/** A LIKE pattern that matches `text` literally (escape character backslash). Browser-safe. */
export function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`)
}
