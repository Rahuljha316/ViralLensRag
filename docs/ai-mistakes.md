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
