import { type Page, expect } from '@playwright/test'

/**
 * Sets `$cfg['SaveCellsAtOnce']` in the preferences of the user signed in on `page`: true makes
 * the record grid collect edits until Save, false (the default) saves each cell as it is
 * committed. A page opened before reads the setting when it is loaded again.
 */
export async function saveCellsAtOnce(page: Page, on: boolean, server = 1): Promise<void> {
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const res = await page.request.post(`/api/servers/${server}/prefs/option`, {
    headers: { 'X-BMA-Token': token },
    data: { path: 'SaveCellsAtOnce', value: on },
  })
  if (!res.ok()) throw new Error(`prefs/option: ${res.status()}`)
}

/** Waits until the grid has no save, and no reload after one, under way: its rows can be edited. */
export async function gridSettled(page: Page, testId = 'engine-grid'): Promise<void> {
  await expect(page.getByTestId(testId)).toHaveAttribute('aria-busy', 'false')
}
