import { englishTranslator } from '@bettermyadmin/i18n'
import { describe, expect, it } from 'vitest'
import { RowImportError, readRowTables } from '../../src/engines/row-import.ts'

describe('the import of a file read row by row', () => {
  it('says why a file cannot be read in plain text, never as HTML with its tags cut out', async () => {
    const error = await readRowTables('ods', Buffer.from('<not xml'), {
      columns: true,
      tr: englishTranslator(),
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RowImportError)
    expect((error as Error).message).toBe(
      'The XML file specified was either malformed or incomplete. Please correct the issue and try again.',
    )
  })
})
