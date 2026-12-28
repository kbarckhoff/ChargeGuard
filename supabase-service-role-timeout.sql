-- Server-side (service role) statement timeout: 300s, the same as the Vercel function maximum.
-- Without it the service role inherits the authenticator's 8s limit, and replacing a large file
-- (ingest_commit_batch: delete the previous CDM lines, which unlinks the last run's findings, then
-- insert the new ones) is cancelled with "canceling statement due to statement timeout".
-- Browser (anon / authenticated) limits are unchanged. Applied on production Dec 28, 2026.
alter role service_role set statement_timeout = '300s';
notify pgrst, 'reload config';
