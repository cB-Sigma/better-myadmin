import type { EngineCompareResponse } from '@bettermyadmin/contracts'
import type { ChangePlan } from '../designer/plan.ts'

/**
 * A comparison as the page shows it: the statements grouped by the object they are about, in the
 * order they run, and the script of the groups a person kept.
 */

export interface CompareGroup {
  object: string
  /** What happens to the object on the target; null for statements about something not listed as a difference. */
  change: 'create' | 'alter' | 'drop' | null
  plan: ChangePlan
}

/** The groups in the order their first statement runs; a difference without a statement has an empty plan. */
export function compareGroups(
  result: Pick<EngineCompareResponse, 'differences' | 'statements'>,
): CompareGroup[] {
  const changes = new Map(result.differences.map((d) => [d.object, d.change]))
  const groups = new Map<string, CompareGroup>()
  for (const st of result.statements) {
    let g = groups.get(st.object)
    if (g === undefined) {
      g = {
        object: st.object,
        change: changes.get(st.object) ?? null,
        plan: { warnings: [], steps: [], classed: true },
      }
      groups.set(st.object, g)
    }
    g.plan.steps.push({ sql: st.query.text, classes: [...st.safety], note: st.note })
  }
  for (const d of result.differences)
    if (!groups.has(d.object))
      groups.set(d.object, {
        object: d.object,
        change: d.change,
        plan: { warnings: [], steps: [], classed: true },
      })
  return [...groups.values()]
}

/**
 * The statements of the kept groups as one script, in the order the comparison gave them: the
 * order matters (a table before the view over it), so it is the comparison's and not the groups'.
 */
export function scriptOf(
  result: Pick<EngineCompareResponse, 'statements'>,
  kept: ReadonlySet<string>,
): string {
  return result.statements
    .filter((st) => kept.has(st.object))
    .map((st) => {
      const text = st.query.text.trimEnd()
      return text.endsWith(';') ? text : `${text};`
    })
    .join('\n\n')
}

/** Whether a statement of the kept groups loses data. */
export function keptDestroys(
  result: Pick<EngineCompareResponse, 'statements'>,
  kept: ReadonlySet<string>,
): boolean {
  return result.statements.some((st) => kept.has(st.object) && st.safety.includes('destructive'))
}
