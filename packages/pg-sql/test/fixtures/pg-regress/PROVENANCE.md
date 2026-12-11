# PostgreSQL regression scripts

The files in `sql/` are the SQL scripts of PostgreSQL's own regression suite, kept exactly as
PostgreSQL publishes them.

| | |
|---|---|
| Project | PostgreSQL, https://www.postgresql.org/ |
| Repository | https://github.com/postgres/postgres |
| Tag | `REL_19_0` |
| Commit | `5c839a2a08b9b87a349be97371fac6c5a2873b10` |
| Path | `src/test/regress/sql/*.sql` (245 files, 5.4 MB) |
| Changes | none |

Only the tests of `packages/pg-sql` read them (`test/differential.test.ts`): the lexer and the
statement splitter are compared with PostgreSQL's parser and with psql over every statement in
them. They are not part of the program or of the Docker image.

To take the scripts of a newer release, replace the files in `sql/` with that tag's
`src/test/regress/sql/*.sql`, update this file, regenerate `../psql-sent.txt` and run the tests.

## Other files made from PostgreSQL

- `packages/pg-sql/src/keywords.ts` is generated from `src/include/parser/kwlist.h` of the same tag
  by `packages/pg-sql/scripts/generate-keywords.ts`. It holds the keyword names and categories.
- `../psql-sent.txt` records which statements psql 19.0 sent to a PostgreSQL 19.0 server for each
  script (`packages/pg-sql/scripts/psql-oracle.sh`, then `psql-oracle.ts`). It holds hashes only.
- `../pg-dump-19.sql` and `../pg-dump-19-inserts.sql` are the output of pg_dump 19.0 for a small
  schema written for these tests. The schema and data are BetterMyAdmin's own.

## Licence

PostgreSQL is released under the PostgreSQL Licence. Its notice, also in `COPYRIGHT` next to this
file, reads:

```
PostgreSQL Database Management System
(also known as Postgres, formerly known as Postgres95)

Portions Copyright (c) 1996-2026, PostgreSQL Global Development Group

Portions Copyright (c) 1994, The Regents of the University of California

Permission to use, copy, modify, and distribute this software and its
documentation for any purpose, without fee, and without a written agreement
is hereby granted, provided that the above copyright notice and this
paragraph and the following two paragraphs appear in all copies.

IN NO EVENT SHALL THE UNIVERSITY OF CALIFORNIA BE LIABLE TO ANY PARTY FOR
DIRECT, INDIRECT, SPECIAL, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, INCLUDING
LOST PROFITS, ARISING OUT OF THE USE OF THIS SOFTWARE AND ITS
DOCUMENTATION, EVEN IF THE UNIVERSITY OF CALIFORNIA HAS BEEN ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.

THE UNIVERSITY OF CALIFORNIA SPECIFICALLY DISCLAIMS ANY WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS FOR A PARTICULAR PURPOSE.  THE SOFTWARE PROVIDED HEREUNDER IS
ON AN "AS IS" BASIS, AND THE UNIVERSITY OF CALIFORNIA HAS NO OBLIGATIONS TO
PROVIDE MAINTENANCE, SUPPORT, UPDATES, ENHANCEMENTS, OR MODIFICATIONS.
```
