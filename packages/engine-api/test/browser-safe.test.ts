import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const src = join(import.meta.dirname, '../src')
const files = readdirSync(src).filter((f) => f.endsWith('.ts'))
const importsOf = (file: string) =>
  [...readFileSync(join(src, file), 'utf8').matchAll(/(?:from|import)\s+'([^']+)'/g)].map(
    (m) => m[1] as string,
  )

describe('the package', () => {
  it('has no runtime dependency: every import is a sibling file', () => {
    for (const file of files) {
      for (const spec of importsOf(file)) expect(spec, `${file} imports ${spec}`).toMatch(/^\.\/[a-z-]+\.ts$/)
    }
    const pkg = JSON.parse(readFileSync(join(src, '../package.json'), 'utf8')) as Record<string, unknown>
    expect(pkg.dependencies).toBeUndefined()
  })

  it('keeps the web entry point free of the server ports', () => {
    const reach = (entry: string, seen = new Set<string>()): Set<string> => {
      if (seen.has(entry)) return seen
      seen.add(entry)
      for (const spec of importsOf(entry)) reach(spec.slice(2), seen)
      return seen
    }
    const web = reach('index.ts')
    for (const serverOnly of ['ports.ts', 'features.ts', 'signon.ts', 'engine.ts', 'server.ts']) {
      expect(web.has(serverOnly), serverOnly).toBe(false)
    }
    expect(reach('server.ts').has('ports.ts')).toBe(true)
  })

  it('does not name a query language in the mandatory core', () => {
    for (const file of ['ports.ts', 'model.ts', 'query.ts', 'change.ts', 'cell.ts', 'ref.ts']) {
      const code = readFileSync(join(src, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
      expect(code, file).not.toMatch(/sql|where\b/i)
    }
  })
})
