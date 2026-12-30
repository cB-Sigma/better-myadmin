import { describe, expect, it } from 'vitest'
import {
  type ColumnRow,
  checkTableEditForm,
  emptyRow,
  formatEnumValues,
  parseEnumValues,
  withAddedRows,
} from './ColumnForm'

/** The column definition form's client logic (docs/features/04-table-level.md › Column form). */
const row = (p: Partial<ColumnRow>): ColumnRow => ({ ...emptyRow(), ...p })

describe('checkTableEditForm (functions.ts)', () => {
  it('requires a length for CHAR/VARCHAR/BIT/BINARY/VARBINARY and refuses UNSIGNED on other types [p04-f66062]', () => {
    for (const type of ['CHAR', 'VARCHAR', 'BIT', 'BINARY', 'VARBINARY']) {
      expect(checkTableEditForm([row({ name: 'a', type, length: '' })], 'add', 't'), type).toEqual({
        text: 'Please enter a valid length!',
        notify: false,
      })
      expect(checkTableEditForm([row({ name: 'a', type, length: '8' })], 'add', 't'), type).toBeNull()
    }
    // a row without a name is skipped (notify: the UNSIGNED refusal is a notification, the rest alerts)
    expect(checkTableEditForm([row({ name: 'a' }), row({ type: 'VARCHAR' })], 'add', 't')).toBeNull()
    expect(
      checkTableEditForm(
        [row({ name: 'a', type: 'VARCHAR', length: '5', attribute: 'UNSIGNED' })],
        'add',
        't',
      ),
    ).toEqual({ text: 'VARCHAR does not support the UNSIGNED attribute.', notify: true })
    expect(
      checkTableEditForm([row({ name: 'a', type: 'TEXT', attribute: 'UNSIGNED ZEROFILL' })], 'add', 't'),
    ).toEqual({ text: 'TEXT does not support the UNSIGNED attribute.', notify: true })
    expect(
      checkTableEditForm([row({ name: 'a', type: 'BIGINT', attribute: 'UNSIGNED' })], 'add', 't'),
    ).toBeNull()
  })

  it('needs at least one column name, and a table name when creating [p04-4dc9ab]', () => {
    expect(checkTableEditForm([row({}), row({ name: '  ' })], 'add', 't')).toEqual({
      text: 'Missing value in the form!',
      notify: false,
    })
    expect(checkTableEditForm([row({ name: 'id' })], 'create', '')).toEqual({
      text: 'Missing value in the form!',
      notify: false,
    })
    expect(checkTableEditForm([row({ name: 'id' })], 'create', 'items')).toBeNull()
    expect(checkTableEditForm([row({ name: 'id' })], 'add', '')).toBeNull()
  })
})

describe('the ENUM/SET editor (onloadEnumSetEditor)', () => {
  it("reads and writes the value list, escaping quotes and backslashes as 'a','b' [p04-9b95d9]", () => {
    expect(parseEnumValues("'a','b\\'c','d''e','f\\\\g'")).toEqual(['a', "b'c", "d'e", 'f\\g'])
    expect(formatEnumValues(['a', "b'c", '', 'f\\g'])).toBe("'a','b''c','f\\\\g'")
    expect(parseEnumValues(formatEnumValues(['x, y', "it's"]))).toEqual(['x, y', "it's"])
  })
})

describe('Add … column(s) (submit_num_fields)', () => {
  // phpMyAdmin ColumnsDefinitionTest::testDisplayFormKeepsPostedValuesWhenAddingColumns
  it('keeps the typed comment and MIME values of each row; the added rows are empty', () => {
    const typed = row({
      name: 'json_column',
      type: 'TEXT',
      comments: 'column comment',
      mime: {
        mimetype: 'text_plain',
        transformation: 'Output/Text_Plain_Json.php',
        transformationOptions: "'output'",
        inputTransformation: 'Input/Text_Plain_JsonEditor.php',
        inputTransformationOptions: "'input'",
      },
    })
    const rows = withAddedRows([typed], 1)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual(typed)
    expect(rows[1]).toEqual(emptyRow())
    expect(rows[1]?.comments).toBe('')
    expect(rows[1]?.mime).toBeUndefined()
    // at least one row is added
    expect(withAddedRows([typed], 0)).toHaveLength(2)
    expect(withAddedRows([typed], 3)).toHaveLength(4)
  })
})
