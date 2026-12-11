import { afterAll, describe, expect } from 'vitest'
import { dropCreatedDatabases } from '../../../tests/pg/support/database.ts'
import { type Scenario, scenarios, sqlOf } from './support.ts'

afterAll(dropCreatedDatabases)

/** Foreign data: wrappers, servers, user mappings and foreign tables, altered in place where PostgreSQL can. */
const EXT = 'CREATE EXTENSION postgres_fdw; CREATE EXTENSION file_fdw;'
const SRV = `CREATE SERVER far FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'db.example', dbname 'shop', port '5432');`
const FT = `CREATE FOREIGN TABLE remote_orders (id integer NOT NULL, total numeric) SERVER far OPTIONS (schema_name 'public', table_name 'orders');`
const noRecreate = (p: Parameters<NonNullable<Scenario['check']>>[0]) =>
  expect(sqlOf(p).filter((s) => /^(DROP|CREATE) /.test(s))).toEqual([])

const foreign: Scenario[] = [
  {
    name: 'create a wrapper, a server, a mapping and a foreign table',
    setup: EXT,
    from: '',
    to: `CREATE FOREIGN DATA WRAPPER mine HANDLER postgres_fdw_handler VALIDATOR postgres_fdw_validator;
         ${SRV} CREATE USER MAPPING FOR PUBLIC SERVER far OPTIONS (user 'reader', password 'secret'); ${FT}
         COMMENT ON SERVER far IS 'the shop'; COMMENT ON FOREIGN DATA WRAPPER mine IS 'ours';`,
  },
  {
    name: 'a server: options added, set and dropped in place',
    setup: EXT,
    from: SRV,
    to: `CREATE SERVER far FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'db2.example', port '5432', fetch_size '500');`,
    check: (p) => {
      noRecreate(p)
      expect(sqlOf(p)).toEqual([
        `ALTER SERVER far OPTIONS (DROP dbname, SET host 'db2.example', ADD fetch_size '500')`,
      ])
    },
  },
  {
    name: 'a server: options in another order are written again',
    setup: EXT,
    from: SRV,
    to: `CREATE SERVER far FOREIGN DATA WRAPPER postgres_fdw OPTIONS (port '5432', host 'db.example', dbname 'shop');`,
    check: noRecreate,
  },
  {
    name: 'a server: version set and removed',
    setup: EXT,
    from: `CREATE SERVER far VERSION '15' FOREIGN DATA WRAPPER postgres_fdw; CREATE SERVER near FOREIGN DATA WRAPPER postgres_fdw;`,
    to: `CREATE SERVER far FOREIGN DATA WRAPPER postgres_fdw; CREATE SERVER near VERSION '19' FOREIGN DATA WRAPPER postgres_fdw;`,
    check: noRecreate,
  },
  {
    name: 'a server on another wrapper is created again, with its foreign table',
    setup: `${EXT} CREATE FOREIGN DATA WRAPPER plain;`,
    from: `${SRV} CREATE FOREIGN TABLE ft (id integer) SERVER far;`,
    to: 'CREATE SERVER far FOREIGN DATA WRAPPER plain; CREATE FOREIGN TABLE ft (id integer) SERVER far;',
    refused: ['far'],
  },
  {
    name: 'a server renamed keeps its mappings and foreign tables',
    setup: EXT,
    from: `${SRV} CREATE USER MAPPING FOR PUBLIC SERVER far OPTIONS (user 'reader'); ${FT}`,
    to: `${SRV.replace('SERVER far', 'SERVER shop')} CREATE USER MAPPING FOR PUBLIC SERVER shop OPTIONS (user 'reader'); ${FT.replace('SERVER far', 'SERVER shop')}`,
    renames: [
      { from: 'server:.far', to: 'server:.shop' },
      { from: 'userMapping:.PUBLIC@far', to: 'userMapping:.PUBLIC@shop' },
    ],
    pure: true,
    check: (p) => expect(sqlOf(p)).toEqual(['ALTER SERVER far RENAME TO shop']),
  },
  {
    name: 'a user mapping: credentials changed in place',
    setup: `${EXT} ${SRV}`,
    from: `CREATE USER MAPPING FOR PUBLIC SERVER far OPTIONS (user 'reader', password 'old');`,
    to: `CREATE USER MAPPING FOR PUBLIC SERVER far OPTIONS (user 'reader', password 'new', password_required 'false');`,
    check: (p) =>
      expect(sqlOf(p)).toEqual([
        `ALTER USER MAPPING FOR PUBLIC SERVER far OPTIONS (SET password 'new', ADD password_required 'false')`,
      ]),
  },
  {
    name: 'a user mapping dropped and one for a role created',
    setup: `${EXT} ${SRV}`,
    from: 'CREATE USER MAPPING FOR PUBLIC SERVER far;',
    to: `CREATE USER MAPPING FOR postgres SERVER far OPTIONS (user 'admin');`,
  },
  {
    name: 'a wrapper: validator removed and options changed',
    setup: EXT,
    from: 'CREATE FOREIGN DATA WRAPPER mine HANDLER postgres_fdw_handler VALIDATOR postgres_fdw_validator;',
    to: `CREATE FOREIGN DATA WRAPPER mine HANDLER postgres_fdw_handler OPTIONS (debug 'on');`,
    check: noRecreate,
  },
  {
    name: 'a foreign table: its options and a column option changed, a column added and one dropped',
    setup: `${EXT} ${SRV}`,
    from: `CREATE FOREIGN TABLE ft (id integer NOT NULL, total numeric OPTIONS (column_name 'amount'), gone text) SERVER far OPTIONS (schema_name 'public', table_name 'orders');`,
    to: `CREATE FOREIGN TABLE ft (id integer NOT NULL, total numeric OPTIONS (column_name 'sum'), note text) SERVER far OPTIONS (schema_name 'sales', table_name 'orders', fetch_size '100');`,
    check: noRecreate,
  },
  {
    name: 'a foreign table cannot move to another server',
    setup: `${EXT} ${SRV} CREATE SERVER other FOREIGN DATA WRAPPER postgres_fdw;`,
    from: 'CREATE FOREIGN TABLE ft (id integer) SERVER far;',
    to: 'CREATE FOREIGN TABLE ft (id integer) SERVER other;',
    refused: ['cannot move to another server'],
  },
  {
    name: 'foreign data dropped: table, mapping, server, wrapper',
    setup: EXT,
    from: 'CREATE FOREIGN DATA WRAPPER mine; CREATE SERVER s1 FOREIGN DATA WRAPPER mine; CREATE USER MAPPING FOR PUBLIC SERVER s1; CREATE FOREIGN TABLE ft (id integer) SERVER s1;',
    to: '',
  },
]

describe('foreign data', () => scenarios(foreign))
