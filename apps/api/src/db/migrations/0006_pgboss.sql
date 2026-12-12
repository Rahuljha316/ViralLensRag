-- 0006: pg-boss schema (PLAN.md §7).
-- The marker line below makes the migration runner first install pg-boss's own DDL
-- (getConstructionPlans('pgboss'), which carries its own BEGIN/COMMIT) as app_owner, so the
-- pgboss schema and everything in it is owned by app_owner. At runtime pg-boss runs as
-- app_runtime with migrate: false and createSchema: false.
--
-- app_runtime gets DML only and no CREATE on the schema. pg-boss issues DDL at runtime only for
-- `partition: true` queues and for persistQueueStats partitions (both off by default, and must
-- stay off), and for index rebuilds during maintenance (to be disabled for app_runtime in M2).
--
-- @pgboss:install

REVOKE ALL ON SCHEMA pgboss FROM PUBLIC;
GRANT USAGE ON SCHEMA pgboss TO app_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES    IN SCHEMA pgboss TO app_runtime;
GRANT USAGE, SELECT, UPDATE           ON ALL SEQUENCES IN SCHEMA pgboss TO app_runtime;
GRANT EXECUTE                         ON ALL FUNCTIONS IN SCHEMA pgboss TO app_runtime;

-- Objects added by future pg-boss migrations (run as app_owner) get the same privileges.
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA pgboss
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA pgboss
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA pgboss
  GRANT EXECUTE ON FUNCTIONS TO app_runtime;
