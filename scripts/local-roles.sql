-- For a brand new local Compose volume only. Application DDL remains a separate step.
\getenv migrator MIGRATION_PASSWORD
\getenv application APPLICATION_PASSWORD
CREATE ROLE kf_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'migrator';
CREATE ROLE kf_application LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'application';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CREATE ON DATABASE khataflow TO kf_migrator;
GRANT USAGE, CREATE ON SCHEMA public TO kf_migrator;
GRANT USAGE ON SCHEMA public TO kf_application;
\getenv identity IDENTITY_PASSWORD
SELECT length(:'identity') > 0 AS use_identity \gset
\if :use_identity
CREATE ROLE kf_identity LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'identity';
GRANT CONNECT ON DATABASE khataflow TO kf_identity;
\endif
