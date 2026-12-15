# USMS staging database setup

This is a one-time bootstrap for a newly created, isolated USMS staging Supabase project.

## Safety boundary

- Use only the dedicated `usms-staging` Supabase project.
- Never use the production database URL here.
- Do not paste database passwords, connection strings, or CA certificates into issues, chat, or commits.
- The GitHub Actions migration secret must use the dedicated `usms_migrator` login, not `postgres`.
- The migration role must remain non-superuser, non-CREATEROLE, non-CREATEDB, and NOBYPASSRLS.

## One-time smoke-test role bootstrap

The CI smoke test switches into a separate NOLOGIN role to verify tenant RLS behavior. The restricted migration account must not be able to create roles. Therefore, create the test role once in the Supabase SQL Editor while connected as the project administrator (`postgres`), on the staging project only:

```sql
CREATE ROLE usms_runtime_test NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT usms_runtime_test TO usms_migrator;
```

If the role already exists, do not run CREATE ROLE again. Instead verify its attributes and membership:

```sql
SELECT
  r.rolname,
  r.rolcanlogin,
  r.rolsuper,
  r.rolcreatedb,
  r.rolcreaterole,
  r.rolreplication,
  r.rolbypassrls,
  pg_has_role('usms_migrator', r.oid, 'MEMBER') AS migrator_can_assume
FROM pg_roles r
WHERE r.rolname = 'usms_runtime_test';
```

Expected: `rolcanlogin=false`, all elevated privilege flags false, and `migrator_can_assume=true`.

The migration script creates application tables as `usms_migrator`. The smoke test then grants the test role only the DML permissions needed for its rollback-based fixtures and RLS assertions. It does not grant login, ownership, superuser, or RLS-bypass privileges to the test role.

## Before dispatching the staging release workflow

1. Confirm the GitHub `staging` environment has `STAGING_MIGRATION_DATABASE_URL` set to the staging `usms_migrator` connection string.
2. Confirm `STAGING_DATABASE_CA_CERT` contains the matching Supabase database CA certificate.
3. Confirm the staging-only role bootstrap above succeeded.
4. Confirm the Supabase project selector shows `usms-staging` and not production.
5. Dispatch `USMS Staging Database Release` only from the `staging` branch after this change is merged and CI is green.

The workflow must not be run against production or with a `postgres` migration connection.
