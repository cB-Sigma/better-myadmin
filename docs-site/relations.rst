.. _relations:

Relations
=========

BetterMyAdmin allows relationships (similar to foreign keys) using MySQL-native
(InnoDB) methods when available and falling back on phpMyAdmin's internal
relations, stored in the :ref:`linked-tables`, when needed. There are two ways of editing these relations, with the
*relation view* and the drag-and-drop *designer* -- both of which are explained
on this page.

.. note::

    You need to have configured the :ref:`linked-tables` for using the internal
    relations (those not enforced by MySQL).

Technical info
--------------

Currently the only MySQL table type that natively supports relationships is
InnoDB. When using an InnoDB table, BetterMyAdmin will create real InnoDB
relations which will be enforced by MySQL no matter which application accesses
the database. In the case of any other table type, BetterMyAdmin enforces the
relations internally and those relations are not applied to any other
application.

Relation view
-------------

In order to get it working, you first have to properly create the
[[pmadb|pmadb]]. Once that is setup, select a table's "Structure" page. Below
the table definition, a link called "Relation view" is shown. If you click that
link, a page will be shown that offers you to create a link to another table
for any (most) fields. Only PRIMARY KEYS are shown there, so if the field you
are referring to is not shown, you most likely are doing something wrong. The
drop-down at the bottom is the field which will be used as the name for a
record.

Relation view example
+++++++++++++++++++++

.. image:: images/pma-relations-relation-view-link.png

.. image:: images/pma-relations-relation-link.png

Let's say you have categories and links and one category can contain several links. Your table structure would be something like this:

-   `category.category_id` (must be unique)
-   `category.name`
-   `link.link_id`
-   `link.category_id`
-   `link.uri`.

Open the relation view (below the table structure) page for the `link` table and for `category_id` field, you select `category.category_id` as master record.

If you now browse the link table, the `category_id` field will be a clickable hyperlink to the proper category record. But all you see is just the `category_id`, not the name of the category.

.. image:: images/pma-relations-relation-name.png

To fix this, open the relation view of the `category` table and in the drop down at the bottom, select "name". If you now browse the link table again and hover the mouse over the `category_id` hyperlink, the value from the related category will be shown as tooltip.

.. image:: images/pma-relations-links.png

Designer
--------

The Designer feature is a graphical way of creating, editing, and displaying
BetterMyAdmin relations. These relations are compatible with those created in
the relation view (and with phpMyAdmin's).

To use this feature, you need a properly configured :ref:`linked-tables` and
must have the :config:option:`$cfg['Servers'][$i]['table_coords']` configured.

To use the designer, select a database's structure page, then look for the
:guilabel:`Designer` tab.

To export the view into PDF, you have to create PDF pages first. The Designer
creates the layout, how the tables shall be displayed. To finally export the
view (as PDF, SVG, EPS or Dia), select your page, which you have created with
the designer.

.. seealso::

    :ref:`faqpdf`

.. _er-diagram:

Diagram
-------

The :guilabel:`Diagram` tab, next to :guilabel:`Designer` on a database's
pages, draws an entity-relationship diagram of the whole database
automatically. It is a BetterMyAdmin addition (phpMyAdmin has no such tab) and
it is read-only: nothing is arranged by hand and nothing is saved, so it needs
no configuration storage and always shows the current structure.

* Every table is a box listing its columns with their types. **PK** marks the
  primary key, **FK** a column that references another table, **UQ** a column
  with a unique index of its own and a ``?`` after the name a column that
  accepts ``NULL``. Views have a dashed border and an italic name.
* A line goes from the referencing column to the referenced one for every
  foreign key (InnoDB). Internal relations from the :ref:`linked-tables` are
  drawn dashed. Relations to tables in another database are only listed in the
  list view.
* The tables are placed automatically: referenced tables to the left of the
  tables that reference them, tables without relations in rows below.
* Drag to move the diagram, use the mouse wheel or pinch to zoom, or the zoom
  buttons and :guilabel:`Zoom to fit`. With the diagram focused, the arrow keys
  move it and :kbd:`+`, :kbd:`-` and :kbd:`0` zoom in, out and to fit.
* Type in the search box to highlight the tables whose name contains the text;
  the first one is centred, :kbd:`Enter` moves to the next.
* The button in a table's header collapses it to its name;
  :guilabel:`Collapse all` and :guilabel:`Expand all` do it for every table.
* Point at a relation to highlight the two tables and columns it links; point
  at a table to highlight its relations. Click a table to open its
  :guilabel:`Structure` page.
* :guilabel:`Export as SVG` and :guilabel:`Export as PNG` save the whole
  diagram as an image, in the colours of the current theme.
* :guilabel:`List view` shows the same information as text: the tables with
  their columns, then every relation.

The diagram shows only the tables and columns your MySQL account has
privileges on. Large databases are read in one request, so the tab stays fast
with hundreds of tables. When a user group hides the Designer, the Diagram is
hidden too.

.. _knowledge-graph:

Knowledge graph
---------------

The :guilabel:`Knowledge graph` tab, after :guilabel:`Diagram`, exports a
database as an ontology or a knowledge graph, for triple stores, graph
databases and graph tools. It is a BetterMyAdmin addition (phpMyAdmin has no
such export) and it only reads: nothing in the database is changed.

Tables become classes (or node labels), columns become properties, rows become
nodes, and foreign keys become links between them. Internal relations from the
:ref:`linked-tables` count like foreign keys.

Choose a format, what it should contain and the tables, look at the start of
the file with :guilabel:`Preview`, then :guilabel:`Export` downloads it.

:guilabel:`Schema only (ontology)` describes the tables, columns and
relations. :guilabel:`Schema and data (knowledge graph)` adds every row.

RDF and ontologies
++++++++++++++++++

These follow the W3C *Direct Mapping of Relational Data to RDF*. Every name
starts with the :guilabel:`Base IRI` (``http://example.org/<database>/`` unless
you give another; it must end with a slash). A row of ``customer`` with the
primary key ``id = 7`` is ``<base>customer/id=7``, its column ``email`` is the
property ``<base>customer#email``, and a foreign key on ``customer_id`` is the
property ``<base>order#ref-customer_id``.

:guilabel:`OWL ontology`
    A class per table, a datatype property per column, an object property per
    relation, the primary key as ``owl:hasKey``, table and column comments.
    With the data: a node per row.
:guilabel:`RDF Schema`
    The same with ``rdfs:Class`` and ``rdf:Property`` only.
:guilabel:`SHACL shapes`
    What a valid row looks like: the datatype of each column, required columns
    (``NOT NULL``), maximum lengths, the values of an ``ENUM``, the class a
    reference must point to. The exported rows conform to these shapes.
:guilabel:`R2RML mapping`
    A mapping an R2RML processor (Ontop, Morph-KGC and others) runs against the
    live database to produce the same triples, so the graph never goes stale.

Each can be written as Turtle, N-Triples, RDF/XML or JSON-LD.

Column types become XML Schema datatypes: integers ``xsd:integer``,
``DECIMAL`` ``xsd:decimal``, ``FLOAT`` and ``DOUBLE`` ``xsd:double``, dates and
times ``xsd:date``, ``xsd:dateTime`` and ``xsd:time``, binary values
``xsd:hexBinary`` (or Base64), ``JSON`` ``rdf:JSON``, spatial values WKT
(``geo:wktLiteral``); text, ``ENUM`` and ``SET`` are plain strings. A ``NULL``
writes nothing. :guilabel:`Treat TINYINT(1) as a boolean` writes ``true`` and
``false`` instead of ``1`` and ``0``. A value that is not valid for its type,
such as the date ``0000-00-00`` or a ``TIME`` beyond 24 hours, is written as a
plain string.

Property graphs
+++++++++++++++

A node per row, labelled with its table, with the columns as properties, and an
edge per foreign key named after the constraint.

:guilabel:`Cypher script`
    Statements for :guilabel:`Neo4j 5`, :guilabel:`Memgraph` or any
    :guilabel:`openCypher` database: uniqueness constraints on the keys, then
    the nodes and the edges in batches. Run it with ``cypher-shell`` or
    ``mgconsole``.
:guilabel:`GraphML`, :guilabel:`GEXF`
    For Gephi, yEd, Cytoscape, NetworkX and most graph tools.
:guilabel:`CSV for bulk import (ZIP)`
    A file per table and per relation with the headers
    ``neo4j-admin database import`` expects, and a README with the command.
    The fastest way to load a large database into Neo4j.
:guilabel:`JSON Graph Format`, :guilabel:`Cytoscape.js JSON`
    For JavaScript libraries and your own programs.
:guilabel:`Graphviz DOT`
    A drawing of the schema: a box per table, an arrow per relation.

:guilabel:`Write junction tables as edges` turns a table that only links two
others (two foreign keys that together are its primary key, and no other
column) into edges between the rows it links. With :guilabel:`Schema only`,
the graph is the schema itself: ``Table`` and ``Column`` nodes with
``HAS_COLUMN`` and ``REFERENCES`` edges.

Semantic models
+++++++++++++++

:guilabel:`Apache Ossie semantic model (OSI)`
    A semantic model in the `Apache Ossie <https://github.com/apache/ossie>`_
    format, formerly called Open Semantic Interchange (OSI), which BI tools,
    semantic layers and AI agents exchange. Tables become datasets with their
    primary and unique keys, columns become fields, foreign keys become
    relationships, and table and column comments become descriptions.

    A database holds no metrics, so the file has none: it is a correct starting
    point to which you add the metrics and the business names yourself.

    :guilabel:`Specification version` chooses between ``0.1.1``, the released
    specification, and ``0.3.0.dev0``, the draft the project is working on
    (it adds a data type per field and may still change; BetterMyAdmin writes
    it as it stood on 5 December 2026). :guilabel:`File format` is YAML or
    JSON. A name that is not a plain identifier is written between double
    quotes in expressions.

Good to know
++++++++++++

* A row is named by its primary key or, without one, by a unique key that
  accepts no ``NULL``. Rows of a table with neither are blank nodes in RDF and
  get a generated ``_rowid`` property in a property graph.
* A relation links rows only when it points at the primary key or a unique key
  of a table that has a key. The page says which relations it leaves out.
* Views are not ticked at first; tick them to export them like tables without
  a key.
* The export reads everything in one read-only transaction, so the rows and
  the links between them describe the same moment (InnoDB), and it is
  streamed, so large databases do not have to fit in memory.
* It shows only the tables and columns your MySQL account has privileges on.
  When a user group hides the Designer, this tab is hidden too.

.. _suggested-relations:

Suggested relations
-------------------

Many databases relate tables without declaring a foreign key. BetterMyAdmin
suggests those relations, so that a knowledge graph export, the diagram, the
designer and the links in :guilabel:`Browse` can use them. It is a
BetterMyAdmin addition. It works by fixed rules, so the same database always
gives the same suggestions, and each suggestion says what it rests on:

* **Recorded statements.** Two tables that are joined in real queries, on a
  column that is a primary or unique key on one side, are probably related.
  BetterMyAdmin reads the statements the server has recorded
  (``performance_schema``) and your own SQL history and bookmarks.
* **Names and types.** A column called ``customer_id`` with the type of
  ``customers.id`` probably points there.
* **Values.** Up to 5,000 values of the column are looked up in the other
  table.

A suggestion that statements join on and whose values match has **high**
confidence. One that only the names and the values support, or that is joined
on but has a few values without a match, has **medium** confidence. A single
weak signal gives **low** confidence. High and medium suggestions come ticked;
low ones are folded away and not ticked. When two tables fit a column equally
well, neither is ticked.

The suggestions are kept, so the pages show them at once with
:guilabel:`Last checked` and a :guilabel:`Check now` button. When you open a
database whose suggestions are older than
:config:option:`$cfg['SuggestRelationsInterval']` (one day by default), they
are refreshed in the background, on your own connection: you see only what
your account can see, and nothing waits for the check.

On the :guilabel:`Knowledge graph` tab, :guilabel:`Use selected` saves the
ticked suggestions as internal relations (see :ref:`linked-tables`) and uses
them in the export. A relation of several columns, or any relation when there
is no configuration storage, is used for that export only, and the file marks
it as inferred. :guilabel:`Not a relation` removes a suggestion for good.

On a table's :guilabel:`Relation view`, the same list for that table appears
below the form, with :guilabel:`Save as internal relation` and, per row,
:guilabel:`Create foreign key`. That shows the ``ALTER TABLE`` statement first
and runs it when you confirm. It is offered only when a foreign key can work:
both tables use an engine with foreign keys, the column types are identical,
and every value was checked and has a matching row. Otherwise the row says
why. A foreign key is never created without that click.

Good to know:

* MariaDB records no statements unless ``performance_schema`` is switched on,
  and an account may lack the privilege to read them
  (``SELECT`` on ``performance_schema.events_statements_summary_by_digest``).
  The page says so and uses the names and the values.
* The server forgets recorded statements when it restarts.
* The checks are bounded: one at a time, three seconds each at most.
