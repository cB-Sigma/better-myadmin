# Pagila

The sample database of this directory is Pagila, the PostgreSQL port of the Sakila sample database.

- Source: https://github.com/devrimgunduz/pagila
- Version: tag `pagila-v3.1.0`, commit `fef9675714cfba1756df4719b5e36075a7ddf90e` (2022-12-13)
- Copyright: Devrim Gündüz. The licence of that version is in `LICENSE.txt`, copied unchanged from
  the tag. (Later releases of Pagila are under the PostgreSQL License; this version is not.)

Version 3.1.0 is used because it loads on every PostgreSQL major the suites run on (15 to 19). The
current upstream schema needs PostgreSQL 18 (`uuidv7()`) and the pgvector extension.

| File | Upstream file | Changes |
|---|---|---|
| `pagila-schema.sql` | `pagila-schema.sql` | none |
| `pagila-data.sql` | `pagila-data.sql` | `rental` and the `payment` partitions keep the rows with `rental_id` up to 1500 (1,499 rows each, of 16,044 and 16,049); every other table is complete |
| `LICENSE.txt` | `LICENSE.txt` | none |
| `trim.py` | | ours: makes `pagila-data.sql` from the upstream file |

To regenerate the data file from a checkout of the tag:

    python3 -I tests/pg/fixtures/pagila/trim.py /path/to/pagila/pagila-data.sql > tests/pg/fixtures/pagila/pagila-data.sql

The files are read by the tests only. They are not part of the program or of the Docker image.
