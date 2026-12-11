.. _postgresql:

PostgreSQL (experimental)
=========================

BetterMyAdmin started as a tool for MySQL and MariaDB. It can also be pointed
at PostgreSQL servers, next to MySQL and MariaDB servers in the same
installation. This support is **experimental and incomplete**: read
:ref:`postgresql-status` before relying on it. Nothing changes for an
installation that configures no PostgreSQL server.

.. _postgresql-versions:

Supported versions
------------------

PostgreSQL 15, 16, 17, 18 and 19, the majors the PostgreSQL project supports.
Every one of them is tested. Logging in to PostgreSQL 13 or 14 works, but the
reverse-engineered definitions (``CREATE`` statements) are refused there.

.. _postgresql-config:

Configuring a PostgreSQL server
-------------------------------

A server is a PostgreSQL server when its
:config:option:`$cfg['Servers'][$i]['engine']` is ``'postgresql'``. The default,
``'mysql'``, stands for MySQL and MariaDB.

.. code-block:: json

    {
      "Servers": [
        { "host": "mysql.internal", "verbose": "MySQL" },
        { "host": "pg.internal", "verbose": "PostgreSQL", "engine": "postgresql",
          "ssl_mode": "verify-full" }
      ]
    }

The directives every server has keep their meaning: ``host``, ``port`` (5432
when not set), ``socket``, ``auth_type``, ``user``, ``password``, ``verbose``,
the ``ssl`` directives, the sign-on directives, ``AllowNoPassword`` and
``AllowDeny``. Four directives exist for PostgreSQL servers only:

* :config:option:`$cfg['Servers'][$i]['maintenance_db']`: the database the
  login and the server-wide pages connect to (default ``postgres``);
* :config:option:`$cfg['Servers'][$i]['ssl_mode']`: when to use TLS and what to
  verify, with the values of libpq's ``sslmode``;
* :config:option:`$cfg['Servers'][$i]['application_name']`: the name of the
  connections in ``pg_stat_activity``;
* :config:option:`$cfg['Servers'][$i]['show_system_schemas']`: whether
  ``pg_catalog`` and ``information_schema`` are listed.

Directives that only make sense for MySQL are ignored on a PostgreSQL server:
the configuration storage (``pmadb`` and its tables, ``controluser``),
``compress``, ``DisableIS``, ``SessionTimeZone`` and tracking.

In the container image the engine is set with ``BMA_ENGINE`` for the one
server of ``BMA_HOST``, or with ``BMA_ENGINES`` for the servers of
``BMA_HOSTS``, in the same order (see :ref:`docker-vars`):

.. code-block:: yaml

    environment:
      BMA_HOSTS: mysql,postgres
      BMA_PORTS: "3306,5432"
      BMA_ENGINES: mysql,postgresql
      BMA_HOST_LABELS: MySQL,PostgreSQL

:file:`docker/examples/mysql-postgresql.compose.yml` in the source tree is a
complete compose file with one server of each kind. The PostgreSQL-only
directives have no variable of their own; set them in a configuration file or
as ``BMA__Servers__2__ssl_mode``.

.. _postgresql-auth:

Logging in
----------

All four authentication modes work: ``cookie``, ``http``, ``config`` and
``signon`` (see :ref:`authentication_modes`). The user is a PostgreSQL role
and the password is checked by the PostgreSQL server, so its
:file:`pg_hba.conf` must accept password logins from BetterMyAdmin's address.

* A refused login shows the server's message and its SQLSTATE, unless
  :config:option:`$cfg['Servers'][$i]['hide_connection_errors']` is set.
* :config:option:`$cfg['Servers'][$i]['AllowRoot']` set to false refuses the
  ``postgres`` role and every other superuser.
* :config:option:`$cfg['Servers'][$i]['AllowNoPassword']` is checked before a
  connection is tried.
* Single sign-on creates PostgreSQL roles the same way it creates MySQL
  accounts (see :ref:`signon-pipeline`).

Two-factor authentication, user preferences and the other features kept in
the configuration storage are not available on a PostgreSQL server yet.

.. _postgresql-together:

MySQL and PostgreSQL together
-----------------------------

One installation serves any mix of servers. The login form and the server
selector list all of them, and show the engine next to a server's name as soon
as more than one engine is configured. Each server has its own session
login, as servers of one engine do. The two kinds differ in one visible way:
PostgreSQL has a schema level between a database and its tables, and
addresses carry it (``…/db/<database>/schema/<schema>/t/<table>``).

.. _postgresql-status:

What works today
----------------

Built and tested against PostgreSQL 15 to 19:

* configuration, the four authentication modes, logout;
* the server side of browsing: the tree of databases, schemas, tables, views,
  materialized views, foreign tables, sequences and functions; search;
  descriptions of tables (columns, keys, indexes, foreign keys, checks);
* rows: filters, sorting, paging, exact and estimated counts, and editing
  rows with or without a primary key;
* running SQL: scripts of several statements, results and errors per
  statement with the error's position, transactions kept open per tab, cancel;
* definitions: the ``CREATE`` statements of a table, a schema or a database,
  checked against ``pg_dump``'s own output;
* administration, on the server side: roles and privileges, sessions and
  locks, settings, statistics, VACUUM/ANALYZE/REINDEX, EXPLAIN, replication
  state.

Not there yet:

* **the pages of the web interface.** The parts above are served through
  BetterMyAdmin's API; the pages that use them are being built, and until they
  are, a PostgreSQL server offers little beyond logging in;
* export and import;
* pages for roles, activity, settings and the other administration data;
* creating and altering tables, extensions, row security policies, foreign
  data wrappers and the other PostgreSQL object kinds;
* the configuration storage features (bookmarks, history, relations,
  two-factor authentication, user preferences);
* the agent API and MCP server (see :ref:`agents`).

Do not expose an installation with PostgreSQL servers to people who expect a
finished tool. MySQL and MariaDB servers of the same installation are not
affected.
