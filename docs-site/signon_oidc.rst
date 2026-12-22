.. _signon-oidc:

Single sign-on with OpenID Connect
==================================

This guide sets up single sign-on with any OpenID Connect provider: Keycloak,
Okta, Google, Authentik, Zitadel, Dex and others. People log in at the
provider, and BetterMyAdmin signs them on to the database server with a
database login of their own, which it creates the first time. Microsoft Entra
ID needs a few more steps, described in :ref:`signon-entra` after you have
read this page.

The steps run on BetterMyAdmin's sign-on helper, described in
:ref:`signon-pipeline`. Everything below uses the example module
:file:`apps/server/examples/signon-oidc.mjs`, which reads its settings from
environment variables, so it works unchanged in the Docker image.

.. contents:: On this page
    :local:
    :depth: 1

How it works
------------

#. Somebody opens BetterMyAdmin. The server they want is a ``signon`` server,
   so BetterMyAdmin sends them to its :config:option:`$cfg['Servers'][$i]['SignonURL']`
   (``/signon/``), which is served by the module named in
   :config:option:`$cfg['Servers'][$i]['SignonPage']`.
#. The page sends the browser to the provider's login page (the authorization
   code flow with PKCE). Nothing is stored on the server meanwhile: the
   ``state``, the ``nonce``, the PKCE verifier and the page to come back to
   travel in a cookie, ``bma_oidc``, encrypted with
   :config:option:`$cfg['blowfish_secret']` and valid for ten minutes.
#. The provider sends the browser back to ``<PUBLIC_URL>/signon/callback``.
   BetterMyAdmin exchanges the code for an ID token at the provider's token
   endpoint and checks the token: its signature (RS256, PS256 or ES256, with
   the keys the provider publishes), the issuer (exactly the issuer you
   configured), the audience (your client ID), the expiry (a minute of clock
   difference is tolerated) and the ``nonce``. From the token it takes the
   subject (``sub``), the e-mail address (``email``), the name shown in the
   interface (``name``, else ``preferred_username``) and the groups
   (``groups``). Each of these claims can be renamed.
#. The **access gate** decides whether this person may sign on to this
   server, and until when (see :ref:`signon-oidc-gates`).
#. The **login policy** gives the database login: its name is the e-mail
   address (the subject when the token has no e-mail address), and its
   password is an HMAC-SHA-256 of the server's number and the subject under a
   secret of yours. Nobody types or sees that password.
#. **Provisioning**: BetterMyAdmin connects to the database server as an
   account you name (the *creator*), creates the login when it does not exist
   and sets its password. The login gets **no privileges**: a database
   administrator grants what the person may do, to the login or to a role.
#. BetterMyAdmin writes the server's ``SignonSession`` cookie, encrypted,
   with the login's name and password, and sends the browser back to the page
   it asked for. From then on BetterMyAdmin connects as that login.

Before you start
----------------

You need:

* **A public HTTPS address** for BetterMyAdmin, such as
  ``https://dbadmin.example.com``, called ``PUBLIC_URL`` below (without a
  slash at the end). Providers send the browser back to that address, and most
  accept only ``https`` there. Put a reverse proxy with TLS in front of
  BetterMyAdmin (see :ref:`securing`).
* **A client registered at the provider**:

  * a confidential client (one with a client secret) using the authorization
    code flow;
  * the redirect URI ``<PUBLIC_URL>/signon/callback``, exactly;
  * the scopes ``openid email profile`` (the default). If the provider puts
    the groups in the token only for a scope of its own, add it with
    ``OIDC_SCOPES``;
  * write down the **issuer** (the URL whose
    ``/.well-known/openid-configuration`` the provider publishes), the
    **client ID** and the **client secret**.

* **A creator account on each database server**, which BetterMyAdmin uses
  only to create logins and set their passwords:

  .. list-table::
     :header-rows: 1
     :widths: 22 78

     * - Server
       - What the creator needs
     * - MySQL, MariaDB, Percona Server
       - ``CREATE USER`` and nothing else::

             CREATE USER 'bma_creator'@'%' IDENTIFIED BY '…';
             GRANT CREATE USER ON *.* TO 'bma_creator'@'%';

         With ``CREATE USER`` an account can set the password of any account
         that does not have ``SYSTEM_USER`` (MySQL 8.0.16 and later). Give
         ``SYSTEM_USER`` to your administrative accounts, and not to the
         creator, so that a sign-on can never change their passwords.
     * - PostgreSQL
       - ``CREATEROLE`` (or a superuser)::

             CREATE ROLE bma_creator LOGIN CREATEROLE PASSWORD '…';

         From PostgreSQL 16 a ``CREATEROLE`` role may only change the roles it
         created, so one creator must create all the logins of a server.
     * - SQL Server
       - ``ALTER ANY LOGIN`` on the server, and, when the server's
         :config:option:`$cfg['Servers'][$i]['default_database']` is not a
         system database, a user in that database who may create users there
         (``db_accessadmin``)::

             CREATE LOGIN bma_creator WITH PASSWORD = N'…';
             GRANT ALTER ANY LOGIN TO bma_creator;
             USE app;
             CREATE USER bma_creator FOR LOGIN bma_creator;
             ALTER ROLE db_accessadmin ADD MEMBER bma_creator;

         Each login is a SQL login made with ``CHECK_POLICY = OFF``; in that
         database it also gets a user without roles.
     * - SQLite
       - Nothing: SQLite has no accounts, so no login is made. The person who
         signed on (their e-mail address, else the subject) and their groups
         are what the server's access rules go by (see :ref:`sqlite-login`).

  These privileges are exactly the ones the test suite gives the creator
  account when it runs the whole sign-on against each kind of server.

* **A secret for the login policy**: 32 random bytes or more, for example
  ``openssl rand -base64 48``. Every database password is derived from it;
  keep it as secret as the creator's password. If it changes, every login
  gets a new password at its next sign-on.

Configure it with Docker
------------------------

The image contains the example module at
:file:`/app/apps/server/examples/signon-oidc.mjs`. Point the server's
``SignonPage`` at it with ``BMA__…`` variables (see :ref:`config`) and give the
module its settings as environment variables:

.. code-block:: yaml

    services:
      bettermyadmin:
        image: ghcr.io/cb-sigma/better-myadmin:2.0.0
        ports: ["127.0.0.1:8080:80"]      # behind your TLS reverse proxy
        volumes: ["bma-data:/var/lib/bettermyadmin"]
        environment:
          # the server, as a signon server served by the example module
          BMA__Servers__1__host: mysql.internal
          BMA__Servers__1__auth_type: signon
          BMA__Servers__1__SignonSession: SignonMysql
          BMA__Servers__1__SignonURL: /signon/
          BMA__Servers__1__LogoutURL: /signon/?logout&server=1
          BMA__Servers__1__SignonPage: /app/apps/server/examples/signon-oidc.mjs
          BMA__Servers__1__SignonCookieParams: '{"lifetime":0,"secure":true,"httponly":true,"samesite":"Lax"}'
          # the provider
          PUBLIC_URL: https://dbadmin.example.com
          OIDC_ISSUER: https://sso.example.com/realms/staff
          OIDC_CLIENT_ID: bettermyadmin
          OIDC_CLIENT_SECRET: ${OIDC_CLIENT_SECRET}
          # the logins
          SIGNON_SECRET: ${SIGNON_SECRET}
          CREATOR_USERNAME: bma_creator
          CREATOR_PASSWORD: ${CREATOR_PASSWORD}
          # who may sign on (see "Who may sign on")
          SIGNON_ALLOWED_DOMAINS: example.com
          SIGNON_ALLOWED_GROUPS: dba,developers
    volumes:
      bma-data:

.. note::

    The example module reads plain variables only: it does not read
    ``*_FILE`` variables. Set ``OIDC_CLIENT_SECRET``, ``SIGNON_SECRET`` and
    ``CREATOR_PASSWORD`` from your secret store, or copy the module and read
    the files in your copy (``fs.readFileSync``).

The variables of the example module:

.. list-table::
   :header-rows: 1
   :widths: 34 66

   * - Variable
     - Meaning
   * - ``OIDC_ISSUER``, ``OIDC_CLIENT_ID``, ``OIDC_CLIENT_SECRET``
     - the provider and your client (required)
   * - ``PUBLIC_URL``
     - BetterMyAdmin's public address; the redirect URI is
       ``<PUBLIC_URL>/signon/callback`` (required)
   * - ``OIDC_CLIENT_AUTH``
     - ``post`` sends the client secret in the request body
       (``client_secret_post``); by default it is sent with HTTP Basic
       (``client_secret_basic``)
   * - ``OIDC_SCOPES``
     - the scopes asked for, separated by spaces or commas (default
       ``openid email profile``)
   * - ``OIDC_SUBJECT_CLAIM``, ``OIDC_EMAIL_CLAIM``, ``OIDC_GROUPS_CLAIM``
     - the claims that hold the subject (default ``sub``), the e-mail address
       (default ``email``) and the groups (default ``groups``; a dotted path
       such as ``realm_access.roles`` reads a nested claim)
   * - ``OIDC_LOGOUT_URL``
     - the provider's log-out page, offered after logging out
   * - ``SIGNON_SECRET``
     - the secret the passwords derive from, 32 bytes or more (required)
   * - ``SIGNON_SHORTEN_NAMES``
     - ``1``: shorten login names that MySQL or MariaDB cannot store (see
       :ref:`signon-oidc-names`)
   * - ``CREATOR_USERNAME``, ``CREATOR_PASSWORD``
     - the creator account (required)
   * - ``CREATOR_USERNAME_<N>``, ``CREATOR_PASSWORD_<N>``
     - the creator account of server ``N``, where it differs
   * - ``SIGNON_ALLOWED_DOMAINS``, ``SIGNON_ALLOWED_GROUPS``
     - people: comma-separated e-mail domains, and groups
   * - ``SIGNON_ALLOWED_CLIENTS``
     - machine clients that may use the agent API, by subject
   * - ``SIGNON_ACCESS_URL``, ``SIGNON_ACCESS_TOKEN``
     - a service of yours that decides each sign-on (see
       :ref:`signon-oidc-gates`)
   * - ``SIGNON_LANDING``, ``SIGNON_PROVIDER_NAME``
     - ``choose``: show a page with a "Sign in with …" link instead of
       sending the browser to the provider at once

Set ``LogoutURL`` as shown. Without it, logging out of BetterMyAdmin leads to
the sign-on page, which sends the browser to the provider, which usually signs
the person in again at once.

``SignonCookieParams`` makes the ``SignonSession`` cookie ``Secure`` and
``HttpOnly``; the defaults inherited from phpMyAdmin are neither. The cookie is
encrypted with :config:option:`$cfg['blowfish_secret']`, which the image
generates once and keeps in the ``/var/lib/bettermyadmin`` volume: keep the
volume, or set ``BMA__blowfish_secret`` yourself.

Configure it with a configuration file
--------------------------------------

Outside Docker, or when you prefer a file, name the module in the
configuration file. A relative path is resolved against BetterMyAdmin's
working directory:

.. code-block:: json

    {
      "Servers": [
        {
          "host": "mysql.internal",
          "auth_type": "signon",
          "SignonSession": "SignonMysql",
          "SignonURL": "/signon/",
          "LogoutURL": "/signon/?logout&server=1",
          "SignonPage": "./apps/server/examples/signon-oidc.mjs",
          "SignonCookieParams": { "secure": true, "httponly": true, "samesite": "Lax" }
        }
      ]
    }

and set the module's environment variables in the service that starts
BetterMyAdmin (a systemd unit's ``EnvironmentFile``, say).

To keep the values in a file instead, copy the example next to your
configuration file and replace its ``env('…')`` calls with values, or write
the settings directly. The smallest module is:

.. code-block:: js

    // signon.mjs
    const settings = (signon) => ({
      sources: signon.sources.oidc({
        issuer: 'https://sso.example.com/realms/staff',
        clientId: 'bettermyadmin',
        clientSecret: process.env.OIDC_CLIENT_SECRET,
        redirectUri: 'https://dbadmin.example.com/signon/callback',
        bearer: true,
      }),
      policy: signon.policies.hmac({ secret: process.env.SIGNON_SECRET }),
      admin: { user: 'bma_creator', password: process.env.CREATOR_PASSWORD },
      gate: signon.gates.allowGroups(['dba', 'developers']),
    })

    export default (request, { signon }) => signon.page(request, settings(signon))
    export const agentCredentials = (request, { signon }) =>
      signon.agentCredentials(request, settings(signon))

The options of ``signon.sources.oidc``, besides those above:
``clientAuth`` (``'basic'`` or ``'post'``), ``scopes``, ``subjectClaim``,
``emailClaim``, ``nameClaim``, ``groupsClaim``, ``groupsOverage``
(``'refuse'`` or ``'none'``, see :ref:`signon-entra-groups`), ``userInfo``
(``true``: also read the provider's UserInfo endpoint, for a provider that
puts the e-mail address or the groups only there), ``bearer`` and
``logoutUrl``. The policy takes ``secret``, ``suffix`` (appended to every
password, for a server-side password policy), ``shortenNames``, ``name`` (a
function of the identity that names the login) and ``host`` (the host part of
MySQL accounts, ``%`` by default). There are no others.

Several servers behind one page
-------------------------------

One sign-on page can serve every server: MySQL, MariaDB, PostgreSQL, SQL
Server and SQLite side by side. Give each server the same ``SignonURL`` and
``SignonPage`` and a ``SignonSession`` name of its own:

.. code-block:: json

    {
      "Servers": [
        { "host": "mysql.internal", "auth_type": "signon",
          "SignonSession": "SignonMysql", "SignonURL": "/signon/",
          "LogoutURL": "/signon/?logout&server=1",
          "SignonPage": "./apps/server/examples/signon-oidc.mjs" },
        { "host": "pg.internal", "engine": "postgresql", "auth_type": "signon",
          "SignonSession": "SignonPg", "SignonURL": "/signon/",
          "LogoutURL": "/signon/?logout&server=2",
          "SignonPage": "./apps/server/examples/signon-oidc.mjs" },
        { "host": "mssql.internal", "engine": "mssql", "default_database": "app",
          "auth_type": "signon", "SignonSession": "SignonMssql", "SignonURL": "/signon/",
          "LogoutURL": "/signon/?logout&server=3",
          "SignonPage": "./apps/server/examples/signon-oidc.mjs" }
      ]
    }

BetterMyAdmin tells the page which server the person asked for
(``/signon/?server=N``), and a login is made on that server when the person
first opens it. With the example module, ``CREATOR_USERNAME_2`` and
``CREATOR_PASSWORD_2`` name the creator of server 2 when it is not the one of
``CREATOR_USERNAME``. Each server's password is different, since the server's
number is part of what it is derived from.

Switching to another server of the same page sends the browser to the
provider again, which normally answers at once without asking while its own
session lasts. With ``SIGNON_LANDING=choose`` (``landing: 'choose'``),
somebody already signed on to another server of the page is sent on without
the choice page in between.

.. _signon-oidc-names:

Login names that are too long
-----------------------------

The login is named after the e-mail address, and e-mail addresses can be longer
than a database server stores:

.. list-table::
   :header-rows: 1
   :widths: 28 72

   * - Server
     - Login names
   * - MySQL, Percona Server
     - 32 characters. A longer name is refused.
   * - MariaDB
     - BetterMyAdmin keeps names to 80 characters, which every MariaDB release
       stores (MariaDB 11.4 stores up to 128). A longer name is refused.
   * - PostgreSQL
     - 63 bytes. A longer name is always shortened: its first 54 bytes,
       ``~`` and eight hexadecimal digits of the SHA-256 of the whole name.
   * - SQL Server
     - 128 characters. A longer name is always shortened the same way, to
       119 characters, ``~`` and eight hexadecimal digits.

A name that MySQL or MariaDB refuses is not sent to the server. The sign-on
page answers ``403`` with ``X-Signon-Status: unprovisionable`` and says "A
database login cannot be made for you on this server: The user name is longer
than 32 characters. Ask an administrator."; the agent API answers ``403`` with
the same reason.

To let such people sign on, set ``SIGNON_SHORTEN_NAMES=1`` (the policy option
``shortenNames: true``). MySQL and MariaDB then shorten a long name as
PostgreSQL and SQL Server do, to the start of the name, ``~`` and eight
hexadecimal digits: ``firstname.lastname@contoso.onmicrosoft.com`` becomes
``firstname.lastname@cont~`` and eight digits. The same address always gives
the same name, and two addresses with the same start give different names.
Names that fit are not changed, so switching it on renames nobody who can
already sign on. Grant privileges to the shortened name; the
:guilabel:`User accounts` page lists it.

.. _signon-oidc-gates:

Who may sign on
---------------

Without a gate, everybody the provider identifies may sign on. The example
module builds its gate from four variables. Leaving one of the first two or
the last unset lets everybody through on its account; machine clients are let
in only when they are listed:

``SIGNON_ALLOWED_DOMAINS``
    People whose e-mail address is of one of these domains (compared without
    regard to case). Somebody whose token has no e-mail address is refused.
``SIGNON_ALLOWED_GROUPS``
    People in at least one of these groups, as the provider names them in the
    groups claim (compared exactly).
``SIGNON_ALLOWED_CLIENTS``
    Machine clients (see :ref:`signon-oidc-agents`), by their subject. When it
    is unset, no machine client may sign on.
``SIGNON_ACCESS_URL``
    A service of yours that is asked on every sign-on, for timed access or
    approvals. BetterMyAdmin sends ``POST <url>`` (with ``Authorization:
    Bearer <SIGNON_ACCESS_TOKEN>`` when that is set) and the body
    ``{"identity": {"subject", "email", "displayName", "groups", "kind",
    "source", "verified"}, "server": {"index", "name", "engine"}}``. The
    service answers ``{"allow": true}``, ``{"allow": true, "until":
    "2026-12-31T17:00:00Z"}`` (or seconds since 1970), or ``{"allow": false,
    "pending": true, "message": "…"}``. When it cannot be reached within five
    seconds, or answers with an error, nobody signs on.

With ``until``, the sign-on ends at that time: the ``SignonSession`` cookie
expires then, and the next request goes to the sign-on page, which asks the
gate again.

In a module of your own, the same gates are ``signon.gates.allowEmailDomains``,
``allowGroups``, ``allowClients`` and ``httpGate``, combined with ``allOf`` and
``anyOf``; :ref:`signon-pipeline` describes them and their options. These are
all the gates there are. A person who is refused sees the page "No access"
(``403``, ``X-Signon-Status: denied``) with the gate's message.

Restricting access at the provider works as well, and is often simpler: most
providers can limit a client to the users or groups assigned to it.

.. _signon-oidc-agents:

Agents and scripts
------------------

With :config:option:`$cfg['AgentApi']` on (``BMA__AgentApi=true``), the
:ref:`agent API and MCP server <agents>` accept a token of the same provider:
``Authorization: Bearer <token>``. The example module sets ``bearer: true``
and exports ``agentCredentials``, which signs on with each request.

The token is checked as the ID token is: signature, issuer, expiry, and an
audience that is your client ID (``bearer: { audience: '…' }`` names another
one). An ID token or a JWT access token both work; an opaque token is ignored.

Who the token is for decides the login:

* **A person's token** gives the person's login, the same one the browser
  gets: the same name and, since the password derives from the subject, the
  same password. The subject claim must therefore be the same in the ID token
  and in the agent's token. If the provider gives each client a different
  subject for the same person, set ``OIDC_SUBJECT_CLAIM`` to a claim that is
  the same for all of them; otherwise the browser and the agent set different
  passwords, and the one that signed on first stops working until BetterMyAdmin
  restarts.
* **A token a client got for itself** (the client credentials grant) is a
  *machine client*. BetterMyAdmin recognises it by the marks providers put on
  such a token: ``gty: client-credentials`` (Auth0), ``idtyp: app``
  (Entra ID), a ``sub`` equal to ``client_id``, ``azp`` or ``cid`` (RFC 9068,
  Okta), or a ``sub`` of the form ``<client>@clients``. A token without an
  e-mail address is not taken for a machine client because of that. In a
  module, ``bearer: { service: (claims) => … }`` decides from the claims
  instead, and ``bearer: { service: 'never' }`` takes every token for a
  person's.

  A machine client gets the login ``svc-<client>``: ``svc-`` and its subject
  up to the first dot, with only letters, digits, ``_`` and ``-`` kept, at most
  28 characters. Its password derives from its subject like a person's. List
  its subject in ``SIGNON_ALLOWED_CLIENTS``.

The access gate is asked as for a browser. Since an agent signs on with every
request, its answer is kept for 30 seconds (``gateCacheMs``), a refusal for 3
seconds at most, and never beyond the grant's ``until``. The login is made once
per BetterMyAdmin process and then reused. A request that the gate refuses, or
whose token is not valid, gets ``401``.

Logging out, and what stays on the database server
--------------------------------------------------

Logging out of BetterMyAdmin closes its connections of that session and leads
to ``LogoutURL``, ``/signon/?logout&server=N``. The page deletes the
``SignonSession`` cookie and says "You are signed out of the database server.";
with ``OIDC_LOGOUT_URL`` set, it links to the provider's log-out page ("Also
sign out at the identity provider").

The database login **stays**: it is not dropped, not locked, and its password
is not changed. It is set again, to the same derived value, at the next sign-on
(MySQL and MariaDB set it every time; PostgreSQL and SQL Server leave it when
they can see that it is already right). Nobody else knows the password, since
it is derived from your secret. The same holds when a grant's ``until`` has
passed.

To take somebody's access away:

* refuse them at the gate or at the provider: they cannot sign on again. A
  session they have keeps working until it ends, at the latest at the
  ``until`` of their grant;
* lock the login with ``signon.lockLogin(…)`` from a module, or yourself
  (``ALTER USER … ACCOUNT LOCK``, ``ALTER ROLE … NOLOGIN``, ``ALTER LOGIN …
  DISABLE``). Signing on does not unlock a locked login;
* or revoke what was granted to the login.

If you drop a login, the next sign-on in a browser creates it again. The agent
API of a running BetterMyAdmin believes the login it made still exists until
the person signs on in a browser or BetterMyAdmin restarts.

Troubleshooting
---------------

The sign-on page shows what went wrong when it concerns the person; problems
of the configuration show "The database login could not be prepared. The
server log has the details." (``502``), and the server log has a line starting
with ``[signon]``.

.. list-table::
   :header-rows: 1
   :widths: 40 60

   * - Message
     - Cause
   * - ``[signon] Error: OpenID discovery <url>: the issuer is …, not …``
       (server log)
     - ``OIDC_ISSUER`` is not exactly the issuer the provider names in its
       discovery document. Copy the ``issuer`` value from
       ``<OIDC_ISSUER>/.well-known/openid-configuration``. A slash at the end
       does not matter.
   * - ``[signon] Error: OpenID discovery <url>: HTTP <status>`` (server log)
     - The discovery document is not there: the issuer is wrong.
   * - ``[signon] TypeError: fetch failed`` (server log)
     - BetterMyAdmin cannot reach the provider: DNS, a firewall, or an
       outgoing proxy.
   * - The provider shows an error about the redirect URI
     - The redirect URI registered at the provider is not exactly
       ``<PUBLIC_URL>/signon/callback``, or ``PUBLIC_URL`` is not the address
       the browser uses. BetterMyAdmin never sees this error.
   * - The identity provider refused the sign-on: …
     - The provider sent the browser back with an error (the person cancelled,
       or is not assigned to the client).
   * - The identity provider issued no ID token: …
     - The code could not be exchanged: usually a wrong or expired client
       secret, or a client authentication method the provider does not accept
       (try ``OIDC_CLIENT_AUTH=post``).
   * - The ID token is from another issuer
     - The token's ``iss`` is not the discovery document's issuer.
   * - The ID token is for another audience
     - The token was not issued to ``OIDC_CLIENT_ID``.
   * - The ID token has expired / The ID token is not valid yet
     - The clocks of BetterMyAdmin's host and the provider differ by more than
       a minute. Synchronise them (NTP).
   * - The sign-on was not started in this browser, or it took too long. Start
       again.
     - The ``bma_oidc`` cookie is missing: more than ten minutes passed at the
       provider, the browser blocks cookies, or ``PUBLIC_URL`` is another host
       than the one the sign-on started on.
   * - The identity provider has not verified this email address
     - The token says ``email_verified: false``.
   * - A database login cannot be made for you on this server: The user name
       is longer than 32 characters. Ask an administrator.
     - See :ref:`signon-oidc-names`. A token without an e-mail address names
       the login after the subject, which is often long and meaningless: ask
       for the ``email`` scope, or set ``OIDC_EMAIL_CLAIM``.
   * - You are in none of the groups that may sign on here.
     - The groups claim has none of ``SIGNON_ALLOWED_GROUPS``, or the token has
       no groups claim at all: check its name (``OIDC_GROUPS_CLAIM``) and that
       the provider puts it in the ID token (some providers need a scope or a
       mapper for it).
   * - Your email address is not of an organisation that may sign on here.
     - The e-mail address is not of ``SIGNON_ALLOWED_DOMAINS``, or the token
       has none.
   * - The access service could not be asked whether you may sign on. Try again
       later.
     - ``SIGNON_ACCESS_URL`` did not answer within five seconds, or answered
       with an error. The server log says why.
   * - The identity provider sent a reference to your groups instead of the
       groups themselves …
     - The person is in more groups than fit in the token; see
       :ref:`signon-entra-groups`.
   * - The bearer token is for another client
     - An agent's token names several audiences and was issued to another
       client (``azp``).
   * - ``401`` from the agent API, "the sign-on module found no credentials in
       this request"
     - The token is missing or not valid, or the gate refused it. A machine
       client must be listed in ``SIGNON_ALLOWED_CLIENTS``.
