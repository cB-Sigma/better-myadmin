import type { EngineError, ObjectRef } from '@bettermyadmin/engine-api'
import { Button, MessageBox } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useEffect, useState } from 'react'
import { ApiError } from '../../lib/api.ts'
import { engineApi } from '../../lib/engine/api.ts'
import { t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useServerScope } from '../shell/scope.ts'
import type { SqlSpan } from '../sql/editor/highlight.ts'

/** What an error says beyond its message: the engine's detail, hint and code, when it gave them. */
export interface ErrorParts {
  message: string
  detail: string | null
  hint: string | null
  code: string | null
  /** The neutral kind of an engine's error ('busy', 'conflict', …); null for anything else. */
  kind: string | null
}

export function errorParts(e: unknown): ErrorParts {
  if (e instanceof ApiError) {
    const env = e.envelope
    return {
      message: env.message,
      detail: env.detail ?? null,
      hint: env.hint ?? null,
      code: env.sqlstate ?? null,
      kind: env.kind ?? null,
    }
  }
  if (isEngineErrorLike(e))
    return { message: e.message, detail: e.detail, hint: e.hint, code: e.sqlState ?? e.code, kind: e.kind }
  return {
    message: e instanceof Error ? e.message : String(e),
    detail: null,
    hint: null,
    code: null,
    kind: null,
  }
}

/**
 * Whether an error says that what was asked for is locked by another connection (kind `busy`):
 * nothing was done, and the same request can be made again.
 */
export const isBusy = (e: unknown): boolean => errorParts(e).kind === 'busy'

const isEngineErrorLike = (e: unknown): e is EngineError =>
  e !== null && typeof e === 'object' && 'kind' in e && 'engine' in e && 'message' in e

/**
 * An error of the engine as the pages show it: the message, then the server's detail and hint on
 * their own lines, and its code (an SQLSTATE) at the end.
 *
 * A lock another connection holds (kind `busy`) is said in the application's words, with the
 * engine's own message under it, and with `onRetry` a button that makes the request again.
 */
export function EngineErrorBox({
  error,
  className,
  onRetry,
  retrying = false,
}: {
  error: unknown
  className?: string
  /** Makes the failed request again; offered for an error that says trying again can help. */
  onRetry?: (() => void) | undefined
  retrying?: boolean
}) {
  const p = errorParts(error)
  const busy = p.kind === 'busy'
  return (
    <MessageBox type="error" {...(className !== undefined ? { className } : {})}>
      <div data-testid="engine-error" data-kind={p.kind ?? undefined}>
        {busy && (
          <div className="font-semibold" data-testid="engine-busy">
            {/* i18n-new: an engine error of kind busy: another connection holds a lock and the wait for it ran out */}
            {t('The database is busy (locked by another connection); try again.')}
          </div>
        )}
        <div className={busy ? 'mt-1 text-[13px]' : undefined}>
          {p.message}
          {p.code !== null && (
            <span className="ml-2 font-mono text-xs opacity-80" title="SQLSTATE">
              [{p.code}]
            </span>
          )}
        </div>
        {p.detail !== null && <div className="mt-1 text-[13px]">{p.detail}</div>}
        {p.hint !== null && (
          <div className="mt-1 text-[13px] italic">
            {/* i18n-new: introduces the server's suggestion that follows an error (PostgreSQL's HINT) */}
            {t('Hint:')} {p.hint}
          </div>
        )}
        {busy && onRetry !== undefined && (
          <div className="mt-2">
            <Button
              size="sm"
              variant="primary"
              disabled={retrying}
              onClick={onRetry}
              data-testid="engine-retry"
            >
              {/* i18n-new: button under a "database is busy" error: makes the same request again */}
              {t('Try again')}
            </Button>
          </div>
        )}
      </div>
    </MessageBox>
  )
}

/** True for the server's "this does not exist" answer. */
export const isNotFound = (e: unknown): boolean =>
  e instanceof ApiError && (e.envelope.kind === 'not-found' || e.status === 404)

/** A page the server's engine, or this connection, does not offer. */
export function NotAvailable({ what }: { what?: string }) {
  return (
    <MessageBox type="notice">
      <span data-testid="engine-not-available">
        {what !== undefined ? `${what}: ` : ''}
        {/* i18n-new: shown in place of a page the kind of database server does not have */}
        {t('This page is not available for this kind of database server.')}
      </span>
    </MessageBox>
  )
}

/** The neutral block of a server's scope: its label, container kinds, languages and ports. */
export function useNeutral(server: number) {
  return useServerScope(server).data?.neutral
}

/** A container ref with the last segment's kind replaced. */
const withKind = (ref: ObjectRef, kind: string): ObjectRef => ({
  server: ref.server,
  path: [...ref.path.slice(0, -1), { kind, name: ref.path.at(-1)?.name ?? '' }],
})

/**
 * The record container a page address names. The address has one segment for every container kind
 * (`t/<name>`); which kind it is (table, view, materialized view, …) the catalog says: the name is
 * looked up among the namespace's containers, and where that finds nothing each kind is asked for
 * in turn. The answer is the container's description, whose `ref` carries the real kind.
 */
export function useContainer(pageRef: ObjectRef, kinds: readonly string[] | undefined) {
  return useQuery({
    queryKey: qk.engineDescription(pageRef),
    enabled: kinds !== undefined && pageRef.path.length > 1,
    staleTime: 30_000,
    retry: false,
    queryFn: async () => {
      const name = pageRef.path.at(-1)?.name ?? ''
      const ns: ObjectRef = { server: pageRef.server, path: pageRef.path.slice(0, -1) }
      const list = kinds ?? []
      const found = (await engineApi.treeChildren(ns, { search: name, kinds: list, limit: 1000 })).nodes.find(
        (n) => n.ref.path.at(-1)?.name === name && list.includes(n.kind),
      )
      if (found !== undefined) return engineApi.describe(found.ref)
      // nothing of any kind has the name: the answer for the first kind (the table) is the one
      // shown, not the one for whichever kind happened to be asked last
      let missing: unknown = null
      for (const kind of list) {
        try {
          return await engineApi.describe(withKind(pageRef, kind))
        } catch (e) {
          if (!isNotFound(e)) throw e
          missing ??= e
        }
      }
      // i18n-new: the address names a table, view or other record container that does not exist
      throw missing ?? new Error(t('Table not found'))
    },
  })
}

let highlighter: Promise<typeof import('../sql/editor/highlight.ts')> | null = null

/**
 * Statements of the server's query language, highlighted with the editor's dialect for it (no
 * manual links: those are MySQL's).
 */
export function EngineCode({
  text,
  editor,
  className = '',
  mark,
}: {
  text: string
  /** `QueryLanguage.editor` of the server's language. */
  editor: string
  className?: string
  /** An offset to point at (the place of an error). */
  mark?: number | null
}) {
  const [spans, setSpans] = useState<SqlSpan[] | null>(null)
  useEffect(() => {
    let alive = true
    setSpans(null)
    highlighter ??= import('../sql/editor/highlight.ts')
    void (async () => {
      const [{ highlightSql }, { loadEditorDialect }] = await Promise.all([
        highlighter as Promise<typeof import('../sql/editor/highlight.ts')>,
        import('../sql/editor/language.ts'),
      ])
      const dialect = await loadEditorDialect(editor as never).catch(() => null)
      if (alive && dialect !== null) setSpans(highlightSql(text, dialect))
    })()
    return () => {
      alive = false
    }
  }, [text, editor])
  let body: ReactNode = text
  if (spans !== null)
    body = spans.map((s, i) =>
      s.cls === '' ? (
        s.text
      ) : (
        // biome-ignore lint/suspicious/noArrayIndexKey: spans are positional
        <span key={i} className={s.cls}>
          {s.text}
        </span>
      ),
    )
  return (
    <pre className={`overflow-x-auto whitespace-pre-wrap font-mono text-xs ${className}`} dir="ltr">
      <code className="sql">{body}</code>
      {mark !== null && mark !== undefined && <ErrorCaret text={text} at={mark} />}
    </pre>
  )
}

/** A caret under the place of an error, as psql draws it. */
function ErrorCaret({ text, at }: { text: string; at: number }) {
  const before = text.slice(0, Math.max(0, Math.min(at, text.length)))
  const column = before.length - (before.lastIndexOf('\n') + 1)
  // only a one-line statement has the caret right under the place
  if (text.includes('\n')) return null
  return (
    <span className="block text-error" aria-hidden data-testid="error-caret">
      {' '.repeat(column)}^
    </span>
  )
}

/** Puts the count into a plural message (`ngettext` leaves `%d` in place, as phpMyAdmin's does). */
export const fill = (message: string, n: number): string =>
  message.replace(/%(1\$)?d/, n.toLocaleString('en-US'))
