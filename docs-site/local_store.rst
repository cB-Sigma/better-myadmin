.. _local-store:

Bookmarks, preferences and tracking without a configuration storage
===================================================================

On a MySQL or MariaDB server, bookmarks, saved preferences, the query
history, the central list of columns, transformations and tracking are kept
in the :ref:`linked-tables`, as in phpMyAdmin. A :ref:`PostgreSQL
<postgresql>`, :ref:`SQL Server <sqlserver>` or :ref:`SQLite <sqlite>` server
has no configuration storage. For those servers BetterMyAdmin keeps the same
things itself, in the local metadata store
(:file:`local-metadata.sqlite` in :config:option:`$cfg['DataDir']`).

Nothing is created in your database server: no schema, no table, no trigger.
The features therefore work for every account, including one that may
create nothing, and they do not appear in a dump of the database.

.. note::

    The store belongs to the BetterMyAdmin installation. Keep
    :config:option:`$cfg['DataDir']` on storage that survives a restart (in
    the container image: a volume on :file:`/var/lib/bettermyadmin`), and
    include it in your backups. Several BetterMyAdmin processes share the
    store by sharing that directory. With an empty ``DataDir`` there is no
    store: bookmarks and preferences then last for the session only, and
    the central columns, transformations and tracking pages are not offered.

What is kept for whom
---------------------

.. list-table::
    :header-rows: 1
    :widths: 30 35 35

    * - Feature
      - Kept per
      - Who sees it
    * - Bookmarks
      - server and login name
      - you; a shared bookmark everyone who logs in to that server
    * - Query history
      - server and login name
      - you
    * - Preferences, two-factor authentication
      - server and login name
      - you
    * - Central columns
      - server and database
      - everyone who can connect to the database
    * - Transformations
      - server, database and table
      - everyone who can see the table; set by those who may alter it (SQLite and SQL Server: who may write to it)
    * - Tracking
      - server, database and table
      - everyone who may read the table's rows

The login name is the role or login you signed in with. On SQLite, which has
no accounts, it is the name your sign-on or the configuration gives you: the
same name the :ref:`file access rules <sqlite>` use.

"Server" is the position of the server in :config:option:`$cfg['Servers']`.
If you reorder the servers of a configuration, what was kept for them moves
with the position.

Bookmarks
---------

The :guilabel:`SQL` page has the two parts you know from a MySQL server.
Type a label next to :guilabel:`Bookmark this SQL query` and press
:guilabel:`Save bookmark` to keep what is in the editor.
:guilabel:`Let every user access this bookmark` shares it with everyone who
logs in to this server (:config:option:`$cfg['AllowSharedBookmarks']`).
Saved bookmarks of the current database appear under
:guilabel:`Bookmarked SQL query`: :guilabel:`Submit` runs one,
:guilabel:`View only` puts it into the editor, :guilabel:`Delete` removes it.
Variables work as described in :ref:`bookmarks`.

Query history
-------------

The SQL page always keeps a history in your browser. With
:config:option:`$cfg['QueryHistoryDB']` set, what you run on the SQL page is
also kept on the server, up to :config:option:`$cfg['QueryHistoryMax']`
entries, and listed under :guilabel:`History kept on the server` in every
browser you log in from. Only scripts that ran without an error are kept. A
password in a statement (``CREATE ROLE … PASSWORD '…'``) is replaced before
the statement is stored.

Preferences and two-factor authentication
-----------------------------------------

:guilabel:`Settings` saves your preferences as on a MySQL server, and
:ref:`two-factor authentication <2fa>` is configured there. Once configured,
the second factor is asked for after the password at every login to that
server with that name. It cannot be configured when ``DataDir`` is empty,
because the choice would be forgotten with the session.

Central columns
---------------

A database has a :guilabel:`Central columns` tab: a list of column
definitions (name, type, null, default, collation) to keep them consistent
across tables. Add a column by hand on that page, or tick columns under
:guilabel:`Media types, transformations and central columns` on a table's
:guilabel:`Structure` page and press :guilabel:`Add to central columns`.
The list is a reference: creating a column from it is not offered yet.

Transformations
---------------

Under :guilabel:`Media types, transformations and central columns` on a
table's :guilabel:`Structure` page, each column can have a media type, a
*browser display transformation* that changes how its values are shown in
the grid, and an *input transformation* applied to what is typed before it
is saved. Options are written as in phpMyAdmin (:ref:`transformations`).

Available display transformations: Hex, SQL, JSON and XML formatting,
Bool2Text, Binary to IPv4/IPv6, Date format, Formatted, Image link, Link,
Long to IPv4, Pre/Append and Substring. Available input transformations:
IPv4/IPv6 to long and Regex validation.

Not available on these servers: External, the file upload plugins, IPv4/IPv6
to binary, the inline image plugins and Download. Display transformations
follow :config:option:`$cfg['BrowseMIME']`.

Tracking
--------

A table has a :guilabel:`Tracking` tab if you may read the table.
:guilabel:`Create version` starts a version: BetterMyAdmin stores the
table's columns, indexes and (where available) its definition as they are,
and from then on records the statements **run through BetterMyAdmin** that
change the table. You choose whether a version records changes of the
structure, of the data, or both. :guilabel:`Tracking report` lists the
recorded statements with time and user, filtered by kind, time and user,
and shows the snapshot. A version can be deactivated, activated and
deleted. The database's :guilabel:`Tracking` tab lists the tracked tables.

What is recorded:

* changes of rows made in the grid and the insert form, with their values;
* on PostgreSQL, statements of the SQL page that name the table
  (``INSERT``, ``UPDATE``, ``DELETE``, ``MERGE``, ``TRUNCATE``, ``COPY … FROM``,
  ``ALTER TABLE``, ``DROP TABLE``, index and trigger statements, ``COMMENT ON``),
  and changes made with the object forms.

What is **not** recorded, so do not use this as an audit log:

* anything run by another program or another tool. Use your server's own
  auditing for that (``pgaudit`` or ``log_statement`` on PostgreSQL, SQL
  Server Audit);
* what a function, procedure, trigger, rule or cascade changes;
* imports, the compare page and maintenance commands;
* on SQL Server and SQLite: statements typed on the SQL page and changes
  made with the object forms. Only changes of rows are recorded there.

A statement is recorded when it ran without an error. If you later roll
back the transaction it ran in, it stays in the report. A renamed table
starts without versions; the versions stay listed under the old name.
