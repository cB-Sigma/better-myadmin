/**
 * Query text of export and import (../dump.ts) that a SQL Server 2012 does not read: used behind a
 * check of the server's version. test/baseline.test.ts does not read this folder.
 */

/** SQL Server 2016: the period columns of a temporal table, which the server writes itself. */
export const NOT_GENERATED = ' AND c.generated_always_type = 0'

/** SQL Server 2017: the value a sequence gave last (NULL when it has given none). */
export const SEQUENCE_LAST_USED = 'CONVERT(nvarchar(50), last_used_value)'
