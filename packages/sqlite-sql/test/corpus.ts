/**
 * Scripts for the differential tests of the splitter (differential.test.ts): each runs from an
 * empty database, so SQLite's own parser can be asked where every statement ends. No line starts
 * a statement with a dot and none is `/` or `go` alone: the sqlite3 shell reads those itself.
 */
export interface CorpusScript {
  name: string
  script: string
}

export const CORPUS: readonly CorpusScript[] = [
  { name: 'two statements', script: 'CREATE TABLE t(a, b);\nINSERT INTO t VALUES (1, 2);\nSELECT * FROM t;' },
  { name: 'no semicolon at the end', script: 'CREATE TABLE t(a);\nSELECT 1' },
  { name: 'empty statements', script: ';;CREATE TABLE t(a);;\n;\nSELECT a FROM t;;' },
  { name: 'semicolon in a string', script: "SELECT 'a;b', 'it''s; here';\nSELECT ';';" },
  { name: 'semicolon in a quoted name', script: 'CREATE TABLE "a;b"("c;d");\nSELECT "c;d" FROM "a;b";' },
  { name: 'semicolon in a bracketed name', script: 'CREATE TABLE [x;y]([p;q]);\nSELECT [p;q] FROM [x;y];' },
  {
    name: 'semicolon in a backticked name',
    script: 'CREATE TABLE `x;y`(`p``;q`);\nSELECT `p``;q` FROM `x;y`;',
  },
  {
    name: 'semicolon in a line comment',
    script: 'SELECT 1 -- not; the end\n+ 2;\nSELECT 3; -- after;\nSELECT 4;',
  },
  {
    name: 'semicolon in a block comment',
    script: 'SELECT /* a; b */ 1;\n/* between; statements */\nSELECT 2 /* c; */;\nSELECT 3;',
  },
  { name: 'a block comment does not nest', script: 'SELECT /* /* inner */ 1;\nSELECT 2;' },
  { name: 'slash star slash is not a comment that closed', script: 'SELECT /*/ ; */ 1;\nSELECT 2;' },
  { name: 'an empty block comment', script: 'SELECT /**/ 1;\nSELECT 2;' },
  { name: 'a block comment that is never closed', script: 'SELECT 1;\n/* the rest; SELECT 2;' },
  { name: 'a line comment at the very end', script: 'SELECT 1;\n-- the end;' },
  { name: 'blob constants', script: "SELECT x'3b', X'003B';\nSELECT 1;" },
  {
    name: 'carriage returns',
    script: 'CREATE TABLE t(a);\r\nINSERT INTO t VALUES (1);\r\nSELECT a\r\nFROM t;\r\n',
  },
  { name: 'a byte order mark', script: '﻿SELECT 1;\n﻿SELECT 2;' },
  {
    name: 'a trigger',
    script: `CREATE TABLE t(a);
CREATE TABLE log(what);
CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN
  INSERT INTO log VALUES ('insert');
  UPDATE log SET what = what || ';';
END;
INSERT INTO t VALUES (1);
SELECT * FROM log;`,
  },
  {
    name: 'a trigger with CASE … END in its body',
    script: `CREATE TABLE t(a);
CREATE TABLE log(what);
CREATE TRIGGER t_au AFTER UPDATE ON t BEGIN
  INSERT INTO log SELECT CASE WHEN new.a > 1 THEN 'big' ELSE 'small' END;
  UPDATE log SET what = CASE what WHEN 'big' THEN 'BIG' END WHERE what = 'big';
END;
SELECT 1;`,
  },
  {
    name: 'a temporary trigger and comments inside it',
    script: `CREATE TABLE t(a);
CREATE TEMP TRIGGER tt BEFORE DELETE ON t BEGIN -- first; comment
  /* second; END; comment */
  SELECT 'END;';
END /* before the semicolon */ ;
CREATE TEMPORARY TRIGGER tu AFTER UPDATE OF a ON t WHEN new.a > 0 BEGIN SELECT 1; END;
SELECT 2;`,
  },
  {
    name: 'a trigger at the end without its semicolon',
    script: 'CREATE TABLE t(a);\nCREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; END',
  },
  {
    name: 'an explained trigger',
    script: 'CREATE TABLE t(a);\nEXPLAIN CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; END;\nSELECT 3;',
  },
  {
    name: 'explain query plan',
    script: 'CREATE TABLE t(a);\nEXPLAIN QUERY PLAN SELECT * FROM t;\nEXPLAIN SELECT 1;\nSELECT 2;',
  },
  {
    name: 'trigger words as names',
    script: `CREATE TABLE "trigger"("end", "create");
CREATE TABLE trigger_log(a);
CREATE TEMP TABLE temp_end(a);
CREATE INDEX end_ix ON "trigger"("end");
INSERT INTO "trigger" VALUES ('create trigger x begin; end;', 1);
SELECT "end" FROM "trigger";`,
  },
  {
    name: 'a transaction that ends with END',
    script:
      'CREATE TABLE t(a);\nBEGIN;\nINSERT INTO t VALUES (1);\nEND;\nBEGIN TRANSACTION;\nCOMMIT;\nSELECT 1;',
  },
  {
    name: 'common table expressions and returning',
    script: `CREATE TABLE t(a INTEGER PRIMARY KEY, b);
WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3) INSERT INTO t(b) SELECT x FROM c;
UPDATE t SET b = b * 2 WHERE a > 1 RETURNING a, b;
WITH u AS (SELECT * FROM t) SELECT count(*) FROM u;
DELETE FROM t RETURNING *;`,
  },
  {
    name: 'views, indexes and a partial index',
    script: `CREATE TABLE t(a, b);
CREATE VIEW v AS SELECT a, b FROM t WHERE b <> ';';
CREATE UNIQUE INDEX t_a ON t(a) WHERE a IS NOT NULL;
CREATE INDEX t_expr ON t(lower(b));
SELECT * FROM v;`,
  },
  {
    name: 'variables and operators',
    script:
      "SELECT ?1, :name, @v, $x;\nSELECT '{\"a\":1}' ->> '$.a', 1 || 2, 1 << 2, 3 != 4, 5 <> 6, 7 == 7;\nSELECT 1.5e+3, .5, 0x1F, 1_000;",
  },
  {
    name: 'a view and a trigger on it',
    script: `CREATE TABLE t(a);
CREATE VIEW v AS SELECT a FROM t;
CREATE TRIGGER v_ii INSTEAD OF INSERT ON v BEGIN INSERT INTO t VALUES (new.a); END;
INSERT INTO v VALUES (1);
SELECT a FROM t;`,
  },
  {
    name: 'everything on one line',
    script:
      'CREATE TABLE t(a); CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; SELECT 2; END; INSERT INTO t VALUES (1); SELECT 3',
  },
]
