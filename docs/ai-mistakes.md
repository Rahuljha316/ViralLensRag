# AI mistakes log

Running record of places the AI (Claude Code) was wrong, and how each was caught.
The README will feature one of these, as the brief requires.

## M0: database, roles, RLS

| #   | What the AI got wrong                                                                                                                                                                                     | How it was caught                                                                  | Fix                                                                                                         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 1   | Assumed `CREATE EXTENSION vector` could run as the non-superuser migration role. pgvector is not a _trusted_ extension.                                                                                   | First `pnpm db:migrate`: `permission denied to create extension "vector"`.         | Bootstrap script (container superuser) creates `vector`; the test-DB reset no longer drops schema `public`. |
| 2   | Wrote `pg_catalog.nullif(...)` in `app_current_user()`. `NULLIF` is SQL syntax, not a function, so it cannot be schema-qualified.                                                                         | Migration 0003 failed: `function pg_catalog.nullif(text, unknown) does not exist`. | Plain `NULLIF`.                                                                                             |
| 3   | Transferred SECURITY DEFINER functions to `app_auth`/`app_maint` _before_ revoking/granting EXECUTE. Without INHERIT on those roles, `app_owner` then lost the right to change the functions' privileges. | Migration 0004 failed: `permission denied for function auth_create_user`.          | Grants first, `ALTER ... OWNER` last (PostgreSQL carries the ACL over to the new owner).                    |
| 4   | `roleCheck()` selected `oid, *` from `pg_roles`, which already has an `oid` column.                                                                                                                       | roleCheck tests: `column reference "oid" is ambiguous`.                            | `SELECT *`.                                                                                                 |
| 5   | Grant test read `information_schema.column_privileges` as `app_runtime`. That view hides grants to roles the current user is not a member of, so `app_maint`'s grants looked absent.                      | V4 test failed with `undefined` for `app_maint`.                                   | Use `has_column_privilege()`/`has_table_privilege()`, which read the real ACLs.                             |
| 6   | Put two statements that are both meant to fail into one transaction; the first failure aborted the transaction, so the second reported `25P02` instead of `42501`.                                        | auth-tables test failure.                                                          | One statement per transaction.                                                                              |

Also verified that the suite _catches_ weakened security: a temporary migration that dropped FORCE RLS on
`chunks`, replaced its isolation policy with `USING (true)` and granted CREATE on `public` made 7 tests fail
(catalog, isolation and roleCheck). The migration was then removed.

## M1: authentication API, sessions, middleware

| #   | What the AI got wrong                                                                                                                                                             | How it was caught                                                                  | Fix                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1   | Augmented `express-serve-static-core` to add `req.auth`. With pnpm's strict layout that package is not resolvable from `apps/api`, so the augmentation silently targeted nothing. | `tsc`: `Invalid module name in augmentation` and `Property 'auth' does not exist`. | `declare global { namespace Express { interface Request { auth?: … } } }`.           |
| 2   | Imported `Algorithm.Argon2id` from `@node-rs/argon2`. It is an ambient `const enum`, which `verbatimModuleSyntax` forbids.                                                        | `tsc`: `Cannot access ambient const enums when 'verbatimModuleSyntax' is enabled`. | Rely on the library default (argon2id); a test asserts the `$argon2id$` hash prefix. |
| 3   | The first full run passed all 111 tests at once, which by itself proves nothing about whether the new tests can fail.                                                             | Not a bug found by a tool: treated a first-time green run as a reason to check.    | Mutation checks (below).                                                             |

Mutation checks: each of these temporary breaks was caught by the M1 tests and then reverted:
taking the user id from an `X-User-Id` header (2 isolation tests failed), disabling the Origin check (3),
skipping the dummy-hash verification for unknown emails (1), not revoking the session on logout (2),
not revoking the old session on login (1), `httpOnly: false` (2), and an unlimited rate limit (2).
