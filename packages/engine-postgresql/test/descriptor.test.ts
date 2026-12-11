import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CAPABILITIES, descriptorIssues } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { PG_SQL, PG_STATIC_CAPABILITIES, postgresqlDescriptor } from '../src/descriptor/index.ts'

const src = resolve(dirname(fileURLToPath(import.meta.url)), '../src')

describe('descriptor', () => {
  it('is well formed', () => {
    expect(descriptorIssues(postgresqlDescriptor)).toEqual([])
  })

  it('identifies the engine and its shape', () => {
    expect(postgresqlDescriptor).toMatchObject({
      id: 'postgresql',
      label: 'PostgreSQL',
      namespaces: ['database', 'schema'],
      defaultPort: 5432,
    })
    expect(postgresqlDescriptor.containers).toEqual(['table', 'view', 'matview', 'foreign-table'])
    expect(postgresqlDescriptor.languages.map((l) => l.id)).toEqual([PG_SQL])
    expect(PG_SQL).toBe('sql:postgresql')
  })

  it('declares its connection settings with defaults', () => {
    const settings = Object.fromEntries(postgresqlDescriptor.connectionSettings.map((s) => [s.name, s]))
    expect(Object.keys(settings)).toEqual([
      'maintenance_db',
      'ssl_mode',
      'application_name',
      'show_system_schemas',
      'show_inaccessible',
    ])
    expect(settings.maintenance_db).toMatchObject({ type: 'string', default: 'postgres' })
    expect(settings.ssl_mode).toMatchObject({
      type: 'enum',
      default: 'prefer',
      values: ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'],
    })
    expect(settings.show_system_schemas).toMatchObject({ type: 'boolean', default: false })
    for (const s of postgresqlDescriptor.connectionSettings) expect(s.doc.length).toBeGreaterThan(10)
  })

  it('declares static capabilities from the vocabulary, without what PostgreSQL lacks', () => {
    expect(postgresqlDescriptor.staticCapabilities).toBe(PG_STATIC_CAPABILITIES)
    for (const key of PG_STATIC_CAPABILITIES) expect(CAPABILITIES).toContain(key)
    expect(new Set(PG_STATIC_CAPABILITIES).size).toBe(PG_STATIC_CAPABILITIES.length)
    expect(PG_STATIC_CAPABILITIES).toEqual(
      expect.arrayContaining(['schemas', 'query.sql', 'edit.rows', 'edit.keyless', 'ddl.transactional']),
    )
    for (const key of [
      'accounts.hosts',
      'objects.event',
      'storageEngines',
      'charsets',
      'binlog',
      'edit.replace',
      'paging.cursor',
    ] as const) {
      expect(PG_STATIC_CAPABILITIES).not.toContain(key)
    }
  })

  it('quotes identifiers for previews', () => {
    expect(postgresqlDescriptor.quoteIdentifier?.('a"b')).toBe('"a""b"')
  })
})

describe('the browser-safe half', () => {
  it('reaches no driver and no Node API', () => {
    const seen = new Set<string>()
    const visit = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const text = readFileSync(file, 'utf8')
      for (const m of text.matchAll(/from\s+'([^']+)'/g)) {
        const spec = m[1] as string
        if (spec.startsWith('.')) visit(resolve(dirname(file), spec))
        else
          expect(['@bettermyadmin/engine-api', '@bettermyadmin/pg-sql'], `${file} imports ${spec}`).toContain(
            spec,
          )
      }
      expect(text).not.toMatch(/\bprocess\.|\bBuffer\b|require\(/)
    }
    visit(resolve(src, 'descriptor/index.ts'))
    expect([...seen].map((f) => f.slice(src.length + 1)).sort()).toEqual(['descriptor/index.ts', 'like.ts'])
  })
})
