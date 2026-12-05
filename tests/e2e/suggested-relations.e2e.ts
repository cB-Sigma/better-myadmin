import { expect, test } from '@playwright/test'
import mysql from 'mysql2/promise'
import { MYSQL, login } from './fixtures.ts'

/**
 * Suggested relations (BetterMyAdmin-only, X66, docs/features/05-database-level.md): relations
 * that are not declared as foreign keys, on the Knowledge graph tab (checked on request, ticked by
 * confidence, rejected, used for the export) and on a table's Relation view (saved as an internal
 * relation, or made a FOREIGN KEY with the statement shown first, and the reasons when it cannot).
 * The e2e server has no configuration storage: saving to pma__relation is covered by
 * apps/server/test/int/relation-suggestions.test.ts.
 */
const RUN = process.env.BMA_E2E_PORT ?? '8099'
const DB = `sr_e2e${RUN}`

test.beforeAll(async () => {
  const c = await mysql.createConnection({ ...MYSQL, multipleStatements: true })
  const ids = Array.from({ length: 20 }, (_, i) => i + 1)
  await c.query(`DROP DATABASE IF EXISTS ${DB}; CREATE DATABASE ${DB}; USE ${DB};
    CREATE TABLE customer (id INT NOT NULL PRIMARY KEY, name VARCHAR(40)) ENGINE=InnoDB;
    CREATE TABLE \`order\` (id INT NOT NULL PRIMARY KEY, customer_id INT NOT NULL) ENGINE=InnoDB;
    CREATE TABLE invoice (id INT NOT NULL PRIMARY KEY, customer_id INT NOT NULL) ENGINE=InnoDB;
    CREATE TABLE legacy (id INT NOT NULL PRIMARY KEY, customer_id INT NOT NULL) ENGINE=MyISAM;
    CREATE TABLE note (id INT NOT NULL PRIMARY KEY, customer_id BIGINT NOT NULL) ENGINE=InnoDB;
    INSERT INTO customer (id, name) VALUES ${ids.map((i) => `(${i}, 'c${i}')`).join(',')};
    INSERT INTO \`order\` VALUES ${ids.map((i) => `(${i}, ${i})`).join(',')};
    INSERT INTO invoice VALUES ${ids.map((i) => `(${i}, ${i === 20 ? 999 : i})`).join(',')};
    INSERT INTO legacy VALUES ${ids.map((i) => `(${i}, ${i})`).join(',')};
    INSERT INTO note VALUES ${ids.map((i) => `(${i}, ${i})`).join(',')};`)
  await c.end()
})
test.afterAll(async () => {
  const c = await mysql.createConnection({ ...MYSQL, multipleStatements: true })
  await c.query(`DROP DATABASE IF EXISTS ${DB}`)
  await c.end()
})

const base = `/s/1/db/${DB}`
test.beforeEach(async ({ page }) => {
  await login(page)
})

const row = (page: import('@playwright/test').Page, table: string) =>
  page.locator('#suggested_relations li', { hasText: `${table}.customer_id → customer.id` })

test.describe
  .serial('suggested relations', () => {
    test('Knowledge graph: checked on request; high and medium ticked, low collapsed and unticked', async ({
      page,
    }) => {
      await page.goto(`${base}/knowledge-graph`)
      const panel = page.locator('#suggested_relations')
      await expect(panel.locator('header')).toContainText('Suggested relations')
      await expect(panel.getByTestId('sr-checked')).toHaveText('Not checked yet.')
      await expect(panel.locator('li')).toHaveCount(0)
      await panel.locator('#sr_check_now').click()
      await expect(panel.getByTestId('sr-checked')).toContainText('Last checked:')
      // the names match and every value has a customer: ticked
      for (const t of ['order', 'legacy', 'note']) {
        await expect(row(page, t)).toBeVisible()
        await expect(row(page, t).getByRole('checkbox')).toBeChecked()
      }
      await expect(row(page, 'order')).toContainText('the name matches')
      await expect(row(page, 'order')).toContainText('all checked values match (20)')
      await expect(row(page, 'note')).toContainText('different integer sizes')
      // one invoice has no customer: low confidence, folded away and not ticked
      const low = panel.getByTestId('sr-low')
      await expect(low.locator('summary')).toHaveText('Low confidence (1): not selected')
      await expect(row(page, 'invoice')).toBeHidden()
      await low.locator('summary').click()
      await expect(row(page, 'invoice')).toContainText('checked values that match: 19 of 20')
      await expect(row(page, 'invoice').getByRole('checkbox')).not.toBeChecked()
      // no foreign-key action on this tab
      await expect(panel.getByText('Create foreign key')).toHaveCount(0)
    })

    test('Knowledge graph: the result is kept; a rejected suggestion stays away; the selected ones go into the export', async ({
      page,
    }) => {
      await page.goto(`${base}/knowledge-graph`)
      const panel = page.locator('#suggested_relations')
      // read from the stored result: no check needed
      await expect(panel.getByTestId('sr-checked')).toContainText('Last checked:')
      await expect(row(page, 'legacy')).toBeVisible()
      await row(page, 'legacy').getByRole('button', { name: 'Not a relation' }).click()
      await expect(row(page, 'legacy')).toHaveCount(0)
      await page.reload()
      await expect(row(page, 'order')).toBeVisible()
      await expect(row(page, 'legacy')).toHaveCount(0)

      // without them the drawing has no edge
      await page.locator('#kg_format_dot').check()
      await page.locator('#kg_preview').click()
      await expect(page.getByTestId('kg-preview')).not.toContainText('->')
      await panel.locator('#sr_use_selected').click()
      // no configuration storage here: used for this export, not saved
      await expect(panel.getByTestId('sr-note')).toHaveText(
        'Used for this export only: 2 (relations of several columns, or no configuration storage).',
      )
      await expect(panel.getByTestId('sr-in-use')).toHaveText(
        'Suggested relations used in this export, marked as inferred: 2.',
      )
      await page.locator('#kg_preview').click()
      const pre = page.getByTestId('kg-preview')
      await expect(pre).toContainText('"order" -> "customer" [label="customer_id", style=dotted];')
      await expect(pre).toContainText('"note" -> "customer" [label="customer_id", style=dotted];')
      await expect(pre).not.toContainText('"invoice" -> "customer"')
      // an ontology says so in words
      await page.locator('#kg_format_owl').check()
      await page.locator('#kg_preview').click()
      await expect(pre).toContainText('Inferred relation: not declared as a foreign key in the database.')
    })

    test('Relation view: the reasons why a foreign key cannot be created', async ({ page }) => {
      for (const [table, why] of [
        ['invoice', 'No foreign key: some values have no matching row.'],
        ['note', 'No foreign key: the column types differ.'],
      ] as const) {
        await page.goto(`${base}/t/${table}/relation`)
        const panel = page.locator('#suggested_relations')
        if (table === 'invoice') await panel.locator('summary').click()
        await expect(row(page, table)).toContainText(why)
        await expect(panel.locator('.create_suggested_fk')).toHaveCount(0)
      }
      // a rejected suggestion is not offered here either; MyISAM has no foreign keys at all
      await page.goto(`${base}/t/legacy/relation`)
      await expect(page.locator('#suggested_relations').getByTestId('sr-none')).toHaveText(
        'No relations to suggest.',
      )
    })

    test('Relation view: only this table; saving without configuration storage says so; a foreign key is created after its statement is shown', async ({
      page,
    }) => {
      await page.goto(`${base}/t/order/relation`)
      const panel = page.locator('#suggested_relations')
      await expect(panel.locator('li')).toHaveCount(1)
      await expect(row(page, 'order').getByRole('checkbox')).toBeChecked()
      await panel.getByRole('button', { name: 'Save as internal relation' }).click()
      await expect(panel.getByTestId('sr-note')).toHaveText(
        'Could not be saved: 1 (relations of several columns, or no configuration storage).',
      )

      await row(page, 'order').getByRole('button', { name: 'Create foreign key' }).click()
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toContainText('Do you really want to execute')
      await expect(dialog).toContainText(
        /ALTER TABLE `order` ADD\s+FOREIGN KEY \(`customer_id`\) REFERENCES `customer`\(`id`\) ON DELETE RESTRICT ON UPDATE RESTRICT;/,
      )
      // not yet
      const c = await mysql.createConnection(MYSQL)
      const count = async () => {
        const [r] = await c.query(
          'SELECT COUNT(*) AS n FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME = ?',
          [DB, 'order', 'customer'],
        )
        return Number((r as Array<{ n: number }>)[0]?.n)
      }
      expect(await count()).toBe(0)
      await dialog.getByRole('button', { name: 'OK' }).click()
      await expect(page.getByText('Your SQL query has been executed successfully.').first()).toBeVisible()
      expect(await count()).toBe(1)
      await c.end()
      // now a declared foreign key of the form above, and no suggestion any more
      await expect(page.locator('select[name^="destination_foreign_table"]').first()).toHaveValue('customer')
      await expect(panel.getByTestId('sr-none')).toHaveText('No relations to suggest.')
      await page.goto(`${base}/knowledge-graph`)
      await expect(page.getByTestId('kg-summary')).toContainText('1 relations')
      await expect(row(page, 'order')).toHaveCount(0)
      await expect(row(page, 'note')).toBeVisible()
    })
  })
