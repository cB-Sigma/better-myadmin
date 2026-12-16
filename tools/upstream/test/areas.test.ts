import { describe, expect, it } from 'vitest'
import { classify, masterPath } from '../areas.ts'

describe('upstream areas', () => {
  it('classifies master paths', () => {
    expect(classify('src/Plugins/Export/ExportSql.php')).toEqual({
      area: 'features/07-export-import',
      kind: 'behaviour',
    })
    expect(classify('resources/po/fr.po').kind).toBe('translations')
    expect(classify('tests/unit/Foo.php').kind).toBe('tests')
    expect(classify('phpstan-baseline.neon').kind).toBe('tooling')
    expect(classify('src/Command/TwigLintCommand.php').kind).toBe('tooling')
  })

  it('reads a path of the 5.2 branch as its master path', () => {
    expect(masterPath('libraries/classes/Display/Results.php')).toBe('src/Display/Results.php')
    expect(masterPath('templates/table/structure.twig')).toBe('resources/templates/table/structure.twig')
    expect(masterPath('src/Display/Results.php')).toBe('src/Display/Results.php')
    // fixes merged from QA_5_2 are behaviour, not tooling
    expect(classify('libraries/classes/Display/Results.php')).toEqual({
      area: 'features/02-browse-results-grid',
      kind: 'behaviour',
    })
    expect(classify('libraries/classes/Controllers/Table/FindReplaceController.php')).toEqual({
      area: 'features/04-table-level',
      kind: 'behaviour',
    })
    expect(classify('libraries/classes/Plugins/Export/ExportSql.php').area).toBe('features/07-export-import')
    expect(classify('libraries/classes/Utils/HttpRequest.php').kind).toBe('behaviour')
    expect(classify('po/lv.po').kind).toBe('translations')
    expect(classify('test/classes/Display/ResultsTest.php').kind).toBe('tests')
    expect(classify('js/src/table/change.js').area).toBe('features/04-table-level')
  })
})
