-- For a brand new local Compose volume only. Application DDL remains a separate step.
\getenv migrator MIGRATION_PASSWORD
\getenv application APPLICATION_PASSWORD
CREATE ROLE kf_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'migrator';
CREATE ROLE kf_application LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'application';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CREATE ON DATABASE khataflow TO kf_migrator;
GRANT USAGE, CREATE ON SCHEMA public TO kf_migrator;
GRANT USAGE ON SCHEMA public TO kf_application;
