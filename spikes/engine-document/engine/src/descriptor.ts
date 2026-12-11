import type { CapabilityKey, EngineDescriptor } from '@bettermyadmin/engine-api'

/** The one query language: a database command as a JSON document (relaxed or canonical Extended JSON). */
export const MONGO_JSON = 'mongodb:json'

export const CONTAINER_KINDS = ['collection', 'view'] as const

export const STATIC_CAPABILITIES: readonly CapabilityKey[] = [
  'query.cancel',
  'edit.rows',
  'edit.unset',
  'edit.replace',
  'edit.returning',
  'filter.raw',
  'count.exact',
  'count.estimate',
  'paging.offset',
  'objects.view',
  'objects.index',
]

export const documentDescriptor: EngineDescriptor = {
  id: 'document',
  label: 'MongoDB (spike)',
  namespaces: ['database'],
  containers: CONTAINER_KINDS,
  defaultPort: 27017,
  connectionSettings: [
    {
      name: 'auth_source',
      type: 'string',
      default: 'admin',
      doc: 'The database the login is defined in.',
    },
  ],
  languages: [{ id: MONGO_JSON, label: 'Command (JSON)', editor: 'json' }],
  staticCapabilities: STATIC_CAPABILITIES,
  // the descriptor must have one, though nothing in this engine quotes a name: see the findings
  quoteIdentifier: (name) => JSON.stringify(name),
}
