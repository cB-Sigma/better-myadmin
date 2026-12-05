import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import mysql from 'mysql2/promise'
import { MYSQL, allTabs, login } from './fixtures.ts'

/**
 * Database → Knowledge graph, the BetterMyAdmin-only ontology and knowledge graph export (X66,
 * docs/features/05-database-level.md): the tab, the format list and the options each format
 * shows, the table list, the preview, the downloaded file and the link from the Diagram.
 */
const RUN = process.env.BMA_E2E_PORT ?? '8099'
const DB = `kg_e2e${RUN}`

test.beforeAll(async () => {
  const c = await mysql.createConnection({ ...MYSQL, multipleStatements: true })
  await c.query(`DROP DATABASE IF EXISTS ${DB}; CREATE DATABASE ${DB};
    CREATE TABLE ${DB}.customer (id INT PRIMARY KEY, email VARCHAR(255) NOT NULL UNIQUE, vip TINYINT(1)) ENGINE=InnoDB COMMENT 'People';
    CREATE TABLE ${DB}.\`order\` (id INT PRIMARY KEY, customer_id INT NULL, placed DATE,
      CONSTRAINT fk_cust FOREIGN KEY (customer_id) REFERENCES customer (id)) ENGINE=InnoDB;
    CREATE TABLE ${DB}.tag (id INT PRIMARY KEY, label VARCHAR(32)) ENGINE=InnoDB;
    CREATE TABLE ${DB}.order_tag (order_id INT, tag_id INT, PRIMARY KEY (order_id, tag_id),
      CONSTRAINT fk_ot_order FOREIGN KEY (order_id) REFERENCES \`order\` (id),
      CONSTRAINT fk_ot_tag FOREIGN KEY (tag_id) REFERENCES tag (id)) ENGINE=InnoDB;
    CREATE TABLE ${DB}.log (line TEXT) ENGINE=InnoDB;
    CREATE VIEW ${DB}.v_customers AS SELECT id, email FROM ${DB}.customer;
    INSERT INTO ${DB}.customer VALUES (1, 'ann@example.org', 1), (2, 'bob@example.org', 0);
    INSERT INTO ${DB}.\`order\` VALUES (10, 1, '2024-05-01'), (11, NULL, NULL);
    INSERT INTO ${DB}.tag VALUES (1, 'new');
    INSERT INTO ${DB}.order_tag VALUES (10, 1);
    INSERT INTO ${DB}.log VALUES ('started');`)
  await c.end()
})
test.afterAll(async () => {
  const c = await mysql.createConnection({ ...MYSQL, multipleStatements: true })
  await c.query(`DROP DATABASE IF EXISTS ${DB}`)
  await c.end()
})

const base = `/s/1/db/${DB}`
const B = `http://example.org/${DB}/`

test.beforeEach(async ({ page }) => {
  await login(page)
})

async function preview(page: import('@playwright/test').Page): Promise<string> {
  await page.locator('#kg_preview').click()
  const pre = page.getByTestId('kg-preview')
  await expect(pre).toBeVisible()
  return (await pre.textContent()) ?? ''
}

test('the Knowledge graph tab after Diagram; the tables with their markers', async ({ page }) => {
  await page.goto(`${base}/structure`)
  const tabs = await allTabs(page)
  expect(tabs.slice(tabs.indexOf('designer'), tabs.indexOf('designer') + 3)).toEqual([
    'designer',
    'diagram',
    'knowledge_graph',
  ])
  const inline = page.locator('#topmenu > li [data-tab="knowledge_graph"]')
  if ((await inline.count()) > 0) await inline.click()
  else {
    await page.locator('#navbarDropdown').click()
    await page.locator('[role="menu"] [data-tab="knowledge_graph"]').click()
  }
  await expect(page).toHaveURL(new RegExp(`${base}/knowledge-graph$`))
  await expect(page.getByRole('heading', { name: 'Knowledge graph' })).toBeVisible()
  await expect(page.getByTestId('kg-summary')).toHaveText('6 tables and views, 3 relations.')
  const tables = page.getByTestId('kg-tables')
  // every table is ticked, the view is not
  for (const t of ['customer', 'order', 'tag', 'order_tag', 'log'])
    await expect(tables.locator(`input[value="${t}"]`)).toBeChecked()
  await expect(tables.locator('input[value="v_customers"]')).not.toBeChecked()
  await expect(tables.locator('li', { hasText: 'v_customers' })).toContainText('view')
  await expect(tables.locator('li', { hasText: 'order_tag' })).toContainText('junction table')
  await expect(tables.locator('li', { hasText: /^log/ })).toContainText('no primary key')
})

test('each format shows the options that change its file', async ({ page }) => {
  await page.goto(`${base}/knowledge-graph`)
  await expect(page.locator('#kg_format_owl')).toBeChecked()
  await expect(page.locator('#kg_content_schema')).toBeChecked()
  // RDF: serialization and base IRI; no junction or database option
  await expect(page.locator('#kg_serialization')).toBeVisible()
  await expect(page.locator('#kg_base_iri')).toHaveAttribute('placeholder', B)
  await expect(page.locator('#kg_junction')).toHaveCount(0)
  await expect(page.locator('#kg_dialect')).toHaveCount(0)
  // SHACL and R2RML describe the schema: no content choice
  await page.locator('#kg_format_shacl').check()
  await expect(page.locator('#kg_content_data')).toHaveCount(0)
  await expect(page.getByTestId('kg-schema-only')).toBeVisible()
  // Cypher: the database, and with the rows the junction option; nothing of RDF
  await page.locator('#kg_format_cypher').check()
  await expect(page.locator('#kg_dialect')).toBeVisible()
  await expect(page.locator('#kg_serialization')).toHaveCount(0)
  await expect(page.locator('#kg_base_iri')).toHaveCount(0)
  await expect(page.locator('#kg_junction')).toHaveCount(0)
  await page.locator('#kg_content_data').check()
  await expect(page.locator('#kg_junction')).toBeChecked()
  await expect(page.locator('#kg_tinyint')).toBeVisible()
  await page.locator('#kg_format_dot').check()
  await expect(page.locator('#kg_dialect')).toHaveCount(0)
  await expect(page.locator('#kg_content_data')).toHaveCount(0)
})

test('preview: the ontology, then the rows; options change it; warnings say what is left out', async ({
  page,
}) => {
  await page.goto(`${base}/knowledge-graph`)
  let text = await preview(page)
  expect(text).toContain('@prefix owl: <http://www.w3.org/2002/07/owl#> .')
  expect(text).toContain(
    `<${B}customer>\n    a owl:Class ;\n    rdfs:label "customer" ;\n    rdfs:comment "People"`,
  )
  expect(text).not.toContain(`<${B}customer/id=1>`)
  await expect(page.getByText('Preview of')).toContainText(`${DB}-owl.ttl`)

  await page.locator('#kg_content_data').check()
  // a change clears the old preview
  await expect(page.getByTestId('kg-preview')).toHaveCount(0)
  text = await preview(page)
  expect(text).toContain(`<${B}customer/id=1>`)
  expect(text).toContain(`<${B}order/id=10>`)
  expect(text).toContain(`<${B}order#ref-customer_id> <${B}customer/id=1>`)
  expect(text).toContain(`<${B}customer#vip> "1"^^xsd:integer`)
  await expect(page.getByTestId('kg-warnings')).toContainText(
    'Rows of tables without a primary key are blank nodes: log.',
  )

  await page.locator('#kg_tinyint').check()
  await page.locator('#kg_base_iri').fill('https://kg.example/shop/')
  await page.locator('#kg_serialization').selectOption('ntriples')
  text = await preview(page)
  expect(text).toContain(
    '<https://kg.example/shop/customer/id=1> <https://kg.example/shop/customer#vip> "true"^^<http://www.w3.org/2001/XMLSchema#boolean> .',
  )

  // a property graph: the junction table as edges, or as nodes
  await page.locator('#kg_format_cypher').check()
  text = await preview(page)
  expect(text).toContain('CREATE (a)-[:`order_tag`]->(b);')
  expect(text).not.toContain('CREATE (n:`order_tag`)')
  await expect(page.getByTestId('kg-warnings')).toContainText(
    'Junction tables are written as edges: order_tag.',
  )
  await page.locator('#kg_junction').uncheck()
  await page.locator('#kg_dialect').selectOption('memgraph')
  text = await preview(page)
  expect(text).toContain('CREATE (n:`order_tag`) SET n = row;')
  expect(text).toContain('CREATE CONSTRAINT ON (n:`customer`) ASSERT n.`id` IS UNIQUE;')
})

test('Apache Ossie semantic model (OSI): version and file format, preview and download', async ({ page }) => {
  await page.goto(`${base}/knowledge-graph`)
  await page.locator('#kg_format_ossie').check()
  // the schema only: no content choice, nothing of RDF or Cypher; the note says there are no metrics
  await expect(page.locator('#kg_content_data')).toHaveCount(0)
  await expect(page.getByTestId('kg-schema-only')).toBeVisible()
  await expect(page.getByTestId('kg-ossie-note')).toContainText('A database holds no metrics')
  await expect(page.locator('#kg_serialization')).toHaveCount(0)
  await expect(page.locator('#kg_base_iri')).toHaveCount(0)
  await expect(page.locator('#kg_dialect')).toHaveCount(0)
  await expect(page.locator('#kg_ossie_version')).toHaveValue('0.1.1')
  await expect(page.locator('#kg_ossie_version option')).toHaveText([
    '0.1.1 (released)',
    '0.3.0.dev0 (draft, may change)',
  ])
  await expect(page.locator('#kg_ossie_syntax')).toHaveValue('yaml')
  // 0.1.1 has no data types, so the TINYINT(1) option has nothing to change
  await expect(page.locator('#kg_tinyint')).toHaveCount(0)

  const text = await preview(page)
  await expect(page.getByText('Preview of')).toContainText(`${DB}.ossie.yaml`)
  expect(text).toContain('version: "0.1.1"\nsemantic_model:\n  - name: ' + DB)
  expect(text).toContain(
    `      - name: order\n        source: '${DB}."order"'\n        primary_key: [id]\n        fields:`,
  )
  expect(text).toContain(
    '          - name: placed\n            expression:\n              dialects:\n                - dialect: ANSI_SQL\n                  expression: placed\n            dimension:\n              is_time: true',
  )
  expect(text).toContain(
    '      - name: fk_cust\n        from: order\n        to: customer\n        from_columns: [customer_id]\n        to_columns: [id]',
  )
  expect(text).not.toContain('metrics:')
  await expect(page.getByTestId('kg-warnings')).toHaveCount(0)

  // the draft: the model at the root, expression.sql and data types; TINYINT(1) can be a boolean
  await page.locator('#kg_ossie_version').selectOption('0.3.0.dev0')
  await page.locator('#kg_ossie_syntax').selectOption('json')
  await page.locator('#kg_tinyint').check()
  const doc = JSON.parse(await preview(page))
  await expect(page.getByText('Preview of')).toContainText(`${DB}.ossie.json`)
  expect(doc.version).toBe('0.3.0.dev0')
  expect(doc.name).toBe(DB)
  expect(doc.datasets.map((d: { name: string }) => d.name)).toEqual([
    'customer',
    'log',
    'order',
    'order_tag',
    'tag',
  ])
  expect(doc.datasets[0]).toEqual({
    name: 'customer',
    source: `${DB}.customer`,
    primary_key: ['id'],
    unique_keys: [['email']],
    description: 'People',
    fields: [
      { name: 'id', expression: { sql: 'id' }, datatype: 'Integer' },
      { name: 'email', expression: { sql: 'email' }, datatype: 'String' },
      { name: 'vip', expression: { sql: 'vip' }, datatype: 'Boolean' },
    ],
  })
  expect(doc.relationships.map((r: { name: string }) => r.name).sort()).toEqual([
    'fk_cust',
    'fk_ot_order',
    'fk_ot_tag',
  ])

  // a view can be a dataset: it has no keys
  await page.getByTestId('kg-tables').locator('input[value="v_customers"]').check()
  const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#kg_export').click()])
  expect(file.suggestedFilename()).toBe(`${DB}.ossie.json`)
  const saved = JSON.parse(readFileSync((await file.path()) as string, 'utf8'))
  expect(saved.datasets.find((d: { name: string }) => d.name === 'v_customers')).toEqual({
    name: 'v_customers',
    source: `${DB}.v_customers`,
    fields: [
      { name: 'id', expression: { sql: 'id' }, datatype: 'Integer' },
      { name: 'email', expression: { sql: 'email' }, datatype: 'String' },
    ],
  })
})

test('the table list chooses what is exported; nothing ticked is refused; a bad base IRI says why', async ({
  page,
}) => {
  await page.goto(`${base}/knowledge-graph`)
  await page.locator('#kg_format_jgf').check()
  await page.locator('#kg_content_data').check()
  await page.getByRole('button', { name: 'Unselect all' }).click()
  await page.locator('#kg_preview').click()
  await expect(page.getByText('Select at least one table.')).toBeVisible()
  await expect(page.getByTestId('kg-preview')).toHaveCount(0)

  const tables = page.getByTestId('kg-tables')
  await tables.locator('input[value="customer"]').check()
  await tables.locator('input[value="v_customers"]').check()
  const graph = JSON.parse(await preview(page)).graph
  expect(Object.keys(graph.nodes)).toEqual(['customer/1', 'customer/2', 'v_customers/_1', 'v_customers/_2'])
  expect(graph.edges).toEqual([])
  await expect(page.getByText('Tables (2 / 6)')).toBeVisible()
  await page.getByRole('button', { name: 'Select all', exact: true }).click()
  await expect(page.getByText('Tables (5 / 6)')).toBeVisible()

  await page.locator('#kg_format_rdfs').check()
  await page.locator('#kg_base_iri').fill('urn:x:')
  await page.locator('#kg_preview').click()
  await expect(page.getByText('The base IRI must end with a slash.')).toBeVisible()
})

test('Export downloads the file the preview began', async ({ page }) => {
  await page.goto(`${base}/knowledge-graph`)
  await page.locator('#kg_content_data').check()
  await page.locator('#kg_serialization').selectOption('ntriples')
  const [nt] = await Promise.all([page.waitForEvent('download'), page.locator('#kg_export').click()])
  expect(nt.suggestedFilename()).toBe(`${DB}-owl.nt`)
  const body = readFileSync((await nt.path()) as string, 'utf8')
  expect(body).toContain(`<${B}customer/id=2> <${B}customer#email> "bob@example.org" .`)
  expect(body).toContain(`<${B}order_tag/order_id=10;tag_id=1> <${B}order_tag#ref-tag_id> <${B}tag/id=1> .`)
  expect(
    body
      .trimEnd()
      .split('\n')
      .every((l) => l.endsWith(' .')),
  ).toBe(true)
  await expect(page.getByText(`The export of ${DB}-owl.nt has started.`)).toBeVisible()

  // the CSV files arrive as one ZIP archive
  await page.locator('#kg_format_csv').check()
  const [zip] = await Promise.all([page.waitForEvent('download'), page.locator('#kg_export').click()])
  expect(zip.suggestedFilename()).toBe(`${DB}-csv.zip`)
  const bytes = readFileSync((await zip.path()) as string)
  expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
  expect(bytes.includes(Buffer.from('nodes_customer.csv'))).toBe(true)
  expect(bytes.includes(Buffer.from('relationships_order__order_tag.csv'))).toBe(true)
})

test('the Diagram links to the Knowledge graph page', async ({ page }) => {
  await page.goto(`${base}/diagram`)
  await page.getByTestId('er-knowledge-graph').click()
  await expect(page).toHaveURL(new RegExp(`${base}/knowledge-graph$`))
  await expect(page.locator('#knowledge_graph_form')).toBeVisible()
})
