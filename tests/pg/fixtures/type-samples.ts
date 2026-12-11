/**
 * Sample literals for every built-in PostgreSQL base, range and multirange type: the rows of the
 * type-fidelity matrix (docs/architecture/18-multi-engine.md, testing).
 *
 * tests/pg/type-fidelity.pg.test.ts lists `pg_type` on the live server and fails when a type has
 * neither samples here nor an entry in {@link NO_INPUT}: a type a new major adds shows up as a
 * failing row, not as silence. Literals are input text (what a user types into a cell); edge values
 * first, because those are the ones a JavaScript number, Date or JSON.parse would damage.
 */
export interface TypeSample {
  literals: string[]
  /** literals only a later major accepts: `[minimum major, literal]` */
  later?: Array<[number, string]>
  /** the first major that has the type (omitted: every supported major) */
  since?: number
}

const INT8_MIN = '-9223372036854775808'
const INT8_MAX = '9223372036854775807'

export const TYPE_SAMPLES: Record<string, TypeSample> = {
  // --- numbers ---------------------------------------------------------------------------------
  bool: { literals: ['t', 'f', 'true', 'no', '1'] },
  int2: { literals: ['-32768', '32767', '0', '-1'] },
  int4: { literals: ['-2147483648', '2147483647', '0'] },
  int8: { literals: [INT8_MIN, INT8_MAX, '9007199254740993', '0'] },
  numeric: {
    literals: [
      '0',
      '-0.00',
      '0.1',
      '1.10',
      '123456789012345678901234567890.123456789012345678901234567890',
      '0.000000000000000000000000000001',
      '1e100',
      '-1e-100',
      'NaN',
      'Infinity',
      '-Infinity',
    ],
  },
  float4: {
    literals: ['0', '-0', '0.1', '1.17549e-38', '3.4028235e+38', '16777217', 'NaN', 'Infinity', '-Infinity'],
  },
  float8: {
    literals: [
      '0',
      '-0',
      '0.1',
      '0.30000000000000004',
      '5e-324',
      '1.7976931348623157e+308',
      '9007199254740993',
      'NaN',
      'Infinity',
      '-Infinity',
    ],
  },
  money: {
    literals: ['$0.00', '$1,234.56', '-$0.01', '$92,233,720,368,547,758.07', '-$92,233,720,368,547,758.08'],
  },
  oid: { literals: ['0', '4294967295', '16384'] },
  oid8: { since: 19, literals: ['0', '18446744073709551615', '4294967296'] },
  xid: { literals: ['0', '3', '4294967295'] },
  xid8: { literals: ['0', '18446744073709551615'] },
  cid: { literals: ['0', '4294967295'] },
  tid: { literals: ['(0,0)', '(0,1)', '(4294967295,65535)'] },
  pg_lsn: { literals: ['0/0', '16/B374D848', 'FFFFFFFF/FFFFFFFF'] },
  // --- character -------------------------------------------------------------------------------
  text: {
    literals: [
      '',
      ' ',
      'plain',
      "it's",
      'a "quoted" word',
      'back\\slash',
      'line one\nline two',
      'tab\there',
      'ünï cödé 日本語 🐘',
      'NULL',
      '{}',
      '\\N',
      ' leading and trailing ',
    ],
  },
  varchar: { literals: ['', 'plain', "it's", 'ünï 日本語', 'trailing  '] },
  bpchar: { literals: ['', 'abc', 'abc   ', ' x '] },
  name: {
    literals: [
      'a_name',
      'Mixed Case',
      'a_very_long_identifier_that_uses_all_sixty_three_bytes_allowed_',
      'ünï',
    ],
  },
  char: { literals: ['a', 'Z', '0', ' '] },
  // --- binary and bits -------------------------------------------------------------------------
  bytea: {
    literals: ['\\x', '\\x00', '\\xdeadbeef', '\\x00ff7f80', 'plain ascii', 'a\\\\b', '\\000\\001\\377'],
  },
  bit: {
    literals: ['1', '0', '10101010', '1111111111111111111111111111111111111111111111111111111111111111'],
  },
  varbit: { literals: ['', '1', '0', '101', '00000000000000001'] },
  // --- date and time ---------------------------------------------------------------------------
  date: {
    literals: [
      '2024-02-29',
      '1970-01-01',
      '0001-01-01',
      '0001-12-31 BC',
      '4713-01-01 BC',
      '5874897-12-31',
      'infinity',
      '-infinity',
    ],
  },
  time: { literals: ['00:00:00', '23:59:59.999999', '24:00:00', '12:34:56.7'] },
  timetz: {
    literals: [
      '00:00:00+00',
      '12:34:56.789+05:45',
      '23:59:59.999999-15:59',
      '24:00:00+00',
      '01:02:03+15:59:59',
    ],
  },
  timestamp: {
    literals: [
      '2024-02-29 12:34:56.789012',
      '1970-01-01 00:00:00',
      '0001-01-01 00:00:00',
      '0044-03-15 12:00:00 BC',
      '4713-01-01 00:00:00 BC',
      '294276-12-31 23:59:59.999999',
      'infinity',
      '-infinity',
    ],
  },
  timestamptz: {
    literals: [
      '2024-02-29 12:34:56.789012+00',
      '2024-03-10 02:30:00 America/New_York',
      '2024-11-03 01:30:00 America/New_York',
      '1900-01-01 00:00:00+05:53:28',
      '1883-11-18 12:00:00 America/New_York',
      '0044-03-15 12:00:00+00 BC',
      '294276-12-31 23:59:59.999999+00',
      'infinity',
      '-infinity',
    ],
  },
  interval: {
    literals: [
      '0',
      '1 year 2 mons 3 days 04:05:06.789',
      '-1 year -2 mons +3 days -04:05:06',
      '1 day -00:00:00.000001',
      'P1Y2M3DT4H5M6S',
      '178000000 years',
      '-178000000 years',
      '2562047788:00:54.775807',
      '1.5 months',
    ],
    later: [
      [17, 'infinity'],
      [17, '-infinity'],
    ],
  },
  // --- structured ------------------------------------------------------------------------------
  uuid: {
    literals: [
      '00000000-0000-0000-0000-000000000000',
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11',
      '{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}',
    ],
  },
  json: {
    literals: [
      'null',
      '0',
      '"text"',
      '{"a": 1,   "a": 2}',
      '[1, 2.50, 1e400, null, true]',
      '{"big": 12345678901234567890.123456789, "u": "\\u00e9\\ud83d\\ude00"}',
      ' { } ',
    ],
  },
  jsonb: {
    literals: [
      'null',
      '0',
      '"text"',
      '{"b": 1, "a": [1, 2.50, null, true], "a ": {}}',
      '12345678901234567890.123456789',
      '1e400',
      '{"é": "\\ud83d\\ude00", "nul": "\\\\u0000"}',
      '[]',
      '{}',
    ],
  },
  jsonpath: {
    literals: [
      '$',
      'lax $."a"."b"',
      'strict $.a[*] ? (@ > 1)',
      '$.a[0 to last]',
      '$ ? (@.name like_regex "^a" flag "i")',
    ],
  },
  xml: {
    literals: [
      '<a/>',
      '<a b="1">t &amp; u &lt; v</a>',
      '<?xml version="1.0"?><r><c>ünï</c></r>',
      'just text',
      '<a/><b/>',
    ],
  },
  // --- network ---------------------------------------------------------------------------------
  inet: {
    literals: [
      '0.0.0.0',
      '192.168.1.5/24',
      '255.255.255.255',
      '::1',
      '2001:db8::1/64',
      '::ffff:1.2.3.4',
      'fe80::1',
    ],
  },
  cidr: { literals: ['10.0.0.0/8', '0.0.0.0/0', '192.168.1.0/24', '2001:db8::/32', '::/0'] },
  macaddr: { literals: ['08:00:2b:01:02:03', '00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff', '0800.2b01.0203'] },
  macaddr8: { literals: ['08:00:2b:01:02:03:04:05', '08:00:2b:01:02:03', 'ff:ff:ff:ff:ff:ff:ff:ff'] },
  // --- geometric -------------------------------------------------------------------------------
  point: { literals: ['(0,0)', '(1.5,-2)', '(1e300,-1e-300)', '(NaN,Infinity)'] },
  line: { literals: ['{1,-1,0}', '{0,1,-5.5}', '[(0,0),(1,1)]'] },
  lseg: { literals: ['[(0,0),(1,1)]', '[(-1.5,2),(3,-4.25)]'] },
  box: { literals: ['(1,1),(0,0)', '(0,0),(1,1)', '(-1.5,-2.5),(-3,-4)'] },
  path: { literals: ['((0,0),(1,1),(2,0))', '[(0,0),(1,1),(2,0)]', '((0,0))'] },
  polygon: { literals: ['((0,0),(1,1),(1,0))', '((0,0),(0,2),(2,2),(2,0))'] },
  circle: { literals: ['<(0,0),5>', '<(1.5,-2),0>', '((0,0),1)'] },
  // --- text search -----------------------------------------------------------------------------
  tsvector: {
    literals: ['', 'a fat cat', "'a':1A 'cat':5 'fat':2B,4C", "'it''s' 'with space':3", "'ünï':1"],
  },
  tsquery: {
    literals: ["'fat' & 'rat'", "'fat' & ( 'rat' | 'cat' ) & !'dog'", "'super':*A <-> 'star'", "'a' <2> 'b'"],
  },
  // --- ranges ----------------------------------------------------------------------------------
  int4range: { literals: ['empty', '[1,10)', '(1,10]', '(,5]', '[5,)', '(,)'] },
  int8range: { literals: ['empty', `[${INT8_MIN},${INT8_MAX})`, '(,)'] },
  numrange: { literals: ['empty', '[1.5,2.5]', '(1.5,2.5)', '[0,)', '(,)'] },
  daterange: { literals: ['empty', '[2024-01-01,2024-12-31]', '[2024-02-29,infinity)', '(,)'] },
  tsrange: {
    literals: ['empty', '[2024-01-01 00:00:00,2024-01-01 12:00:00)', '("2024-01-01 00:00:00.5",infinity)'],
  },
  tstzrange: {
    literals: [
      'empty',
      '[2024-01-01 00:00:00+00,2024-01-02 00:00:00+00)',
      '(,"2024-03-10 02:30:00 America/New_York"]',
    ],
  },
  int4multirange: { literals: ['{}', '{[1,3),[5,8)}', '{(,0),[10,)}', '{[1,2),[2,3)}'] },
  int8multirange: { literals: ['{}', `{[${INT8_MIN},0),[1,${INT8_MAX})}`] },
  nummultirange: { literals: ['{}', '{[1.5,2.5],(3,4)}', '{(,)}'] },
  datemultirange: { literals: ['{}', '{[2024-01-01,2024-02-01),[2024-03-01,2024-04-01)}'] },
  tsmultirange: { literals: ['{}', '{[2024-01-01 00:00:00,2024-01-02 00:00:00)}'] },
  tstzmultirange: { literals: ['{}', '{[2024-01-01 00:00:00+00,2024-01-02 00:00:00+00)}'] },
  // --- object identifiers by name ---------------------------------------------------------------
  regclass: { literals: ['pg_class', 'pg_catalog.pg_type', '-', '0', '99999999'] },
  regtype: { literals: ['integer', 'timestamp with time zone', 'pg_catalog.int4[]', 'character varying'] },
  regproc: { literals: ['now', 'pg_catalog.pg_backend_pid', '-'] },
  regprocedure: { literals: ['sum(integer)', 'pg_catalog.substring(text,integer,integer)'] },
  regoper: { literals: ['||/', 'pg_catalog.||/', '0'] },
  regoperator: { literals: ['+(integer,integer)', '-(NONE,integer)'] },
  regnamespace: { literals: ['pg_catalog', 'public', 'information_schema'] },
  regrole: { literals: ['postgres', 'pg_monitor', '-'] },
  regconfig: { literals: ['english', 'pg_catalog.simple'] },
  regdictionary: { literals: ['simple', 'english_stem'] },
  regcollation: { literals: ['"C"', '"POSIX"', 'pg_catalog."default"'] },
  regdatabase: { since: 19, literals: ['postgres', 'template0', '-'] },
  // --- system ----------------------------------------------------------------------------------
  aclitem: { literals: ['postgres=arwdDxt/postgres', '=r/postgres', 'bma_test=r*w/postgres'] },
  refcursor: { literals: ['a_cursor', 'cursor with space', '<unnamed portal 1>'] },
  pg_snapshot: { literals: ['10:20:10,14,15', '1:1:'] },
  txid_snapshot: { literals: ['10:20:10,14,15', '1:1:'] },
}

/**
 * Types no client can send a value of: their input function refuses. The value is the reason; the
 * test asserts the refusal, so a major that starts accepting input fails here and gets samples.
 * `until`: the last major that refuses (omitted: all).
 */
export const NO_INPUT: Record<string, { reason: string; until?: number }> = {
  gtsvector: { reason: 'the GiST key of tsvector; never a column type' },
  pg_node_tree: { reason: 'stored expression trees of the catalogs; read with pg_get_expr()' },
  pg_ndistinct: { reason: 'extended statistics of pg_statistic_ext_data' },
  pg_dependencies: { reason: 'extended statistics of pg_statistic_ext_data' },
  pg_mcv_list: { reason: 'extended statistics of pg_statistic_ext_data' },
  pg_brin_bloom_summary: { reason: 'the summary of a BRIN bloom index' },
  pg_brin_minmax_multi_summary: { reason: 'the summary of a BRIN minmax-multi index' },
}

/**
 * Session settings that change how values are printed. A grid cell must equal the output function's
 * text under each of them (oracle O3): the engine may not assume the defaults.
 *
 * `readBack`: whether the printed form is also valid input for the same value. It is with the
 * defaults. It is not once extra_float_digits rounds (the largest double prints as
 * 1.79769313486232e+308, which is out of range as input): an edit must never send back the text a
 * cell shows under such settings, which is why the engine reads with the defaults.
 */
export const SESSION_VARIANTS: Array<{ name: string; settings: Record<string, string>; readBack: boolean }> =
  [
    { name: 'defaults', settings: {}, readBack: true },
    {
      name: 'SQL dates, standard intervals, escaped bytea',
      readBack: false,
      settings: {
        DateStyle: 'SQL, DMY',
        IntervalStyle: 'sql_standard',
        bytea_output: 'escape',
        extra_float_digits: '0',
        TimeZone: 'Asia/Kathmandu',
      },
    },
    {
      name: 'German dates, ISO 8601 intervals',
      readBack: false,
      settings: {
        DateStyle: 'German, DMY',
        IntervalStyle: 'iso_8601',
        TimeZone: 'America/St_Johns',
        extra_float_digits: '-3',
      },
    },
  ]
