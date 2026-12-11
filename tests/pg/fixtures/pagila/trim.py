#!/usr/bin/env python3
"""Makes pagila-data.sql of this directory from Pagila's own pagila-data.sql (see PROVENANCE.md).

    python3 -I tests/pg/fixtures/pagila/trim.py /path/to/pagila/pagila-data.sql > pagila-data.sql

Kept in full: every table but `rental` and the `payment` partitions. Those two keep the rows of the
first RENTALS rentals (by rental_id), so every foreign key still holds; the sequences keep their
upstream values. Nothing else is changed.
"""
import re
import sys

RENTALS = 1500

keep_rental = None  # column index of rental_id in the COPY block being read, or None
out = sys.stdout
with open(sys.argv[1], encoding="utf-8") as f:
    for line in f:
        m = re.match(r"COPY public\.(\w+) \(([^)]*)\) FROM stdin;", line)
        if m:
            table, cols = m.group(1), [c.strip() for c in m.group(2).split(",")]
            keep_rental = cols.index("rental_id") if table == "rental" or table.startswith("payment") else None
            out.write(line)
            continue
        if line == "\\.\n":
            keep_rental = None
            out.write(line)
            continue
        if keep_rental is not None and int(line.split("\t")[keep_rental]) > RENTALS:
            continue
        out.write(line)
