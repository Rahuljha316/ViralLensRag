#!/usr/bin/env bash
# Runs once, as the container superuser, when the pgdata volume is first initialised.
# Creates the cluster-level objects that need superuser rights: login and NOLOGIN roles,
# role memberships and the two databases. Everything else is done by migrations as app_owner.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v owner_pw="$APP_OWNER_PASSWORD" -v runtime_pw="$APP_RUNTIME_PASSWORD" <<'SQL'
-- Migration role: owns tables, the public schema (as database owner) and the pgboss schema.
CREATE ROLE app_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'owner_pw';

-- Runtime role used by the API and worker. Owns nothing, is a member of nothing.
CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'runtime_pw';

-- Owners of SECURITY DEFINER functions. Cannot log in.
CREATE ROLE app_auth  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE app_maint NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- app_owner must be able to hand function ownership to app_auth / app_maint (ALTER ... OWNER TO
-- requires SET on the target role). No privilege inheritance.
GRANT app_auth  TO app_owner WITH INHERIT FALSE, SET TRUE;
GRANT app_maint TO app_owner WITH INHERIT FALSE, SET TRUE;

CREATE DATABASE rag      OWNER app_owner;
CREATE DATABASE rag_test OWNER app_owner;

REVOKE ALL ON DATABASE rag      FROM PUBLIC;
REVOKE ALL ON DATABASE rag_test FROM PUBLIC;
GRANT CONNECT ON DATABASE rag      TO app_runtime;
GRANT CONNECT ON DATABASE rag_test TO app_runtime;

-- pgvector is not a trusted extension: only a superuser can create it. citext and pgcrypto are
-- trusted and are created by migrations as app_owner.
\connect rag
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
\connect rag_test
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
SQL
