.. _signon-entra:

Single sign-on with Microsoft Entra ID
======================================

This guide adds what Microsoft Entra ID (formerly Azure Active Directory)
needs to the general guide, :ref:`signon-oidc`. Read that one first: the
creator accounts, the Docker and configuration-file setups, the gates, logging
out and troubleshooting are the same.

.. note::

    Here BetterMyAdmin signs people in with Entra ID and creates **database
    logins** for them: MySQL users, PostgreSQL roles, or SQL Server **SQL
    logins** with a password only BetterMyAdmin knows. This is not SQL Server's
    own Microsoft Entra authentication (logins ``FROM EXTERNAL PROVIDER``),
    which BetterMyAdmin does not support as a way to connect (see
    :ref:`sqlserver`). A SQL Server that already has a Windows or Entra login
    of the same name as a person keeps it as it is, and that person cannot
    sign on there.

.. contents:: On this page
    :local:
    :depth: 1

Register the application
------------------------

In the `Microsoft Entra admin center <https://entra.microsoft.com>`_, under
:guilabel:`Identity` › :guilabel:`Applications` › :guilabel:`App
registrations`, choose :guilabel:`New registration`:

* **Name**: anything, such as "BetterMyAdmin".
* **Supported account types**: *Accounts in this organizational directory only*
  (single tenant). See :ref:`signon-entra-tenant` for why.
* **Redirect URI**: platform :guilabel:`Web`, the address
  ``<PUBLIC_URL>/signon/callback``, for example
  ``https://dbadmin.example.com/signon/callback``. Entra ID accepts ``http``
  only for ``localhost``.

Then, on the application's pages:

#. :guilabel:`Overview`: write down the **Application (client) ID** and the
   **Directory (tenant) ID**.
#. :guilabel:`Certificates & secrets` › :guilabel:`New client secret`: copy its
   **Value** (not its ID) at once; it is not shown again. A client secret
   **expires** (after the period you choose, at most two years). When it has
   expired, nobody can sign on and the page says "The identity provider issued
   no ID token: AADSTS7000222: …". Note the date, and add the new secret before
   the old one expires.
#. :guilabel:`Token configuration` › :guilabel:`Add optional claim` ›
   :guilabel:`ID`: add ``email`` if you want the login named after the mail
   address (see :ref:`signon-entra-email`).
#. Groups or app roles, if a gate goes by them: see :ref:`signon-entra-groups`.

The settings of the example module :file:`signon-oidc.mjs`:

.. code-block:: sh

    OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0
    OIDC_CLIENT_ID=<application (client) id>
    OIDC_CLIENT_SECRET=<the secret's value>
    OIDC_CLIENT_AUTH=post
    OIDC_SUBJECT_CLAIM=oid
    OIDC_EMAIL_CLAIM=preferred_username
    OIDC_LOGOUT_URL=https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/logout
    PUBLIC_URL=https://dbadmin.example.com
    SIGNON_SECRET=<32 random bytes or more>
    SIGNON_SHORTEN_NAMES=1
    CREATOR_USERNAME=bma_creator
    CREATOR_PASSWORD=<the creator's password>
    SIGNON_ALLOWED_DOMAINS=contoso.com

with the rest of the server's settings as in :ref:`signon-oidc` (Docker or
configuration file). In a module of your own the same are the options
``issuer``, ``clientId``, ``clientSecret``, ``clientAuth: 'post'``,
``subjectClaim: 'oid'``, ``emailClaim: 'preferred_username'`` and
``logoutUrl`` of ``signon.sources.oidc``, and ``shortenNames: true`` of the
policy. Why each:

``OIDC_CLIENT_AUTH=post``
    Sends the secret in the body of the token request, the way Microsoft's own
    examples do. Client secrets of Entra ID often contain characters such as
    ``~`` that HTTP Basic must encode.
``OIDC_SUBJECT_CLAIM=oid``
    Entra ID's ``sub`` is different for every application a person signs in
    to. The person's object ID, ``oid``, is the same in every token of the
    tenant. The password of the login derives from the subject, so with
    ``oid`` the token an agent gets through another application registration
    gives the same login *and* the same password as the browser (see
    :ref:`signon-oidc-agents`). Choose it before the first sign-on: changing
    the subject later changes every password once, which is harmless, and
    every machine client's login name, which must then be granted again.
``OIDC_EMAIL_CLAIM=preferred_username`` and ``SIGNON_SHORTEN_NAMES=1``
    See below.

.. _signon-entra-tenant:

The issuer, and why single tenant
---------------------------------

The issuer of a tenant is ``https://login.microsoftonline.com/<tenant-id>/v2.0``
(with the tenant's ID, not its domain name, so that it matches the tokens
character for character). BetterMyAdmin compares issuers exactly: the
discovery document must name the issuer you configured, and every token must
carry the issuer of the discovery document.

The multi-tenant endpoints (``common``, ``organizations``) do not work. Their
discovery document names the issuer
``https://login.microsoftonline.com/{tenantid}/v2.0``, a pattern each tenant's
tokens fill in differently, so the first sign-on fails, and the server log
says::

    [signon] Error: OpenID discovery https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration:
    the issuer is https://login.microsoftonline.com/{tenantid}/v2.0, not https://login.microsoftonline.com/common/v2.0

That is deliberate: accepting any tenant would let anybody with an account
in any Entra tenant sign on. Register the application in the tenant of the
people who use it. Guests invited to that tenant sign in through it too.

A token of the older v1.0 endpoint has the issuer
``https://sts.windows.net/<tenant-id>/`` and is refused with "The bearer token
is from another issuer" (see :ref:`signon-entra-agents`).

.. _signon-entra-email:

The e-mail address and the login name
-------------------------------------

Entra ID often leaves the ``email`` claim out: for members of the tenant it is
there only when you add the optional claim, and then only when the user has
a mail address. Without an e-mail address BetterMyAdmin names the login after
the subject: with ``oid`` a 36-character object ID, with ``sub`` a
43-character opaque string. Neither tells an administrator who it is, and
neither fits a MySQL user name. Two ways out:

* ``OIDC_EMAIL_CLAIM=preferred_username`` (``emailClaim:
  'preferred_username'``): the user principal name (UPN), such as
  ``ada.lovelace@contoso.com``, which every member has. This is the setting
  above. The UPN is also what ``SIGNON_ALLOWED_DOMAINS`` checks.
* The optional ``email`` claim (``OIDC_EMAIL_CLAIM`` unset): the user's mail
  address. Users without one are named after their subject.

Microsoft documents both claims as values a tenant's administrators can
change. That is why the password does not derive from them but from the
subject; a renamed person gets a new login under the new name. Keep the
application single-tenant, where only your administrators set these values.

The name shown in BetterMyAdmin is the ``name`` claim (scope ``profile``),
else ``preferred_username``.

User principal names are often longer than MySQL's 32 characters
(``firstname.lastname@contoso.onmicrosoft.com`` has 42). With
``SIGNON_SHORTEN_NAMES=1`` such a name becomes ``firstname.lastname@cont~``
and eight hexadecimal digits on MySQL; without it the person sees "A database
login cannot be made for you on this server: The user name is longer than 32
characters." MariaDB takes 80 characters here, PostgreSQL shortens names
longer than 63 bytes and SQL Server names longer than 128 characters on their
own. :ref:`signon-oidc-names` has the details.

.. _signon-entra-groups:

Groups and app roles
--------------------

Three ways to limit who may sign on, from the simplest:

**Assignment at Entra ID.** Under :guilabel:`Enterprise applications`, open the
application, set :guilabel:`Properties` › :guilabel:`Assignment required?` to
:guilabel:`Yes`, and add the users (or groups) under :guilabel:`Users and
groups`. People who are not assigned cannot sign in at all, and BetterMyAdmin
needs no gate for it. Assigning groups needs an Entra ID P1 or P2 licence.

**App roles.** Under :guilabel:`App roles`, create a role, for example with
the value ``Database.Admin`` and the member type :guilabel:`Users/Groups`, and
assign people or groups to it under :guilabel:`Enterprise applications` ›
:guilabel:`Users and groups`. The token then has the claim ``roles`` with the
values of the person's roles. Set::

    OIDC_GROUPS_CLAIM=roles
    SIGNON_ALLOWED_GROUPS=Database.Admin

(``groupsClaim: 'roles'`` and ``allowGroups(['Database.Admin'])``; the groups
claim can be any claim). Roles have readable names and only the application's
own roles are sent, so the token never overflows.

**Groups.** :guilabel:`Token configuration` › :guilabel:`Add groups claim`
adds the claim ``groups``, which holds the groups' **object IDs**, not their
names. List those IDs::

    SIGNON_ALLOWED_GROUPS=0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0

Choose :guilabel:`Groups assigned to the application` there when you can:
the token then holds only those groups. With :guilabel:`Security groups` or
:guilabel:`All groups`, a person who is in more groups than fit in a token
(about 200 in a JWT) gets a token **without** the ``groups`` claim, and with a
reference to Microsoft Graph instead (the claims ``_claim_names`` and
``_claim_sources``). BetterMyAdmin does not follow that reference, and refuses
the sign-on:

    The identity provider sent a reference to your groups instead of the groups
    themselves (you are in more groups than fit in a token), and BetterMyAdmin
    does not follow it. Ask an administrator to send only the groups assigned
    to the application, or app roles.

It refuses rather than taking the person for a member of no group, because the
person's groups are unknown. A module whose gate does not go by groups can set
``groupsOverage: 'none'`` on the source, which reads such a token as having no
groups.

.. _signon-entra-agents:

Agents and scripts
------------------

The :ref:`agent API <agents>` accepts Entra ID access tokens for the
application. In its registration:

#. :guilabel:`Expose an API`: set the :guilabel:`Application ID URI` (the
   default is ``api://<client-id>``), and for agents that act as a person add a
   scope, such as ``Database.Use``.
#. :guilabel:`Manifest`: set the access token version to 2
   (``"requestedAccessTokenVersion": 2``, called ``accessTokenAcceptedVersion``
   in the older manifest format). A version 2 token has the issuer
   ``https://login.microsoftonline.com/<tenant-id>/v2.0`` and the client ID
   as its audience, as BetterMyAdmin expects; a version 1 token has another
   issuer and is refused.
#. :guilabel:`Token configuration` › :guilabel:`Add optional claim` ›
   :guilabel:`Access`: add ``idtyp``. It is what tells an application's token
   from a person's (below).

**A person's token**: an agent's own application registration asks for the
scope ``api://<client-id>/Database.Use`` in the person's name. With
``OIDC_SUBJECT_CLAIM=oid`` the token gives the same login and password as the
browser.

**An application's token** (client credentials): a service with its own
application registration and secret asks the token endpoint
``https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token`` for the
scope ``api://<client-id>/.default`` with ``grant_type=client_credentials``.
To give it roles, create app roles with the member type
:guilabel:`Applications` in BetterMyAdmin's registration and grant them to the
service under its :guilabel:`API permissions` (with admin consent).

BetterMyAdmin takes a token for an application's when it has ``idtyp: app``,
the optional claim of step 3. **Without that claim an application's token is
taken for a person's**: it has no e-mail address and no groups, so a gate of
groups or domains refuses it, and without a gate it would get a login named
after its object ID. Other markers (``azp``, ``roles``) do not tell the two
apart in Entra ID's tokens.

An application gets the login ``svc-`` followed by the first 28 characters of
its subject: with ``OIDC_SUBJECT_CLAIM=oid``, the object ID of the service's
**service principal** (the :guilabel:`Object ID` under
:guilabel:`Enterprise applications`, not the one under :guilabel:`App
registrations`). List that ID in ``SIGNON_ALLOWED_CLIENTS``::

    SIGNON_ALLOWED_CLIENTS=a4d4bfe1-5cc2-4d0f-8e1c-4a52f3b7d0b9

and grant privileges to ``svc-a4d4bfe1-5cc2-4d0f-8e1c-4a52`` on the database
server. To check what a token holds, decode it (its middle part is base64url
JSON) and look at ``iss``, ``aud``, ``oid``, ``idtyp`` and ``roles``.

What was checked, and how
-------------------------

BetterMyAdmin's test suite runs the whole sign-on of this page, through the
example module, against a local stand-in for Entra ID that issues tokens
shaped as Entra ID's: the v2.0 issuer of a tenant, no ``email`` and the UPN in
``preferred_username``, groups as object IDs, the overage reference, a UPN
longer than 32 characters, a person's access token with a different ``sub``
and the same ``oid``, and an application token with and without ``idtyp``. It
runs against MySQL, MariaDB, PostgreSQL and SQL Server, with creator accounts
that have exactly the privileges listed in :ref:`signon-oidc`. The steps in
the Entra admin center and the names of its pages are Microsoft's and can
change; the claims they produce are what the tests rely on.
