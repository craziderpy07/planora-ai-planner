-- Track calendar synchronization jobs and queue changes from database triggers.
-- Run after latest_features.sql. Safe to rerun.
BEGIN;
ALTER TABLE calendar_connections ADD COLUMN IF NOT EXISTS google_subject TEXT;
CREATE TABLE IF NOT EXISTS google_sync_jobs (
    user_id UUID NOT NULL REFERENCES calendar_connections(user_id) ON DELETE CASCADE,
    resource_type TEXT NOT NULL CHECK (resource_type IN ('task', 'event')),
    resource_id UUID NOT NULL,
    google_event_id TEXT NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', ''),
    pending BOOLEAN NOT NULL DEFAULT TRUE,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error TEXT,
    PRIMARY KEY (user_id, resource_type, resource_id)
);
CREATE INDEX IF NOT EXISTS google_sync_pending ON google_sync_jobs(next_attempt) WHERE pending;
CREATE OR REPLACE FUNCTION enqueue_google_sync() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item RECORD;
BEGIN
    IF TG_OP = 'DELETE' THEN item := OLD; ELSE item := NEW; END IF;
    IF EXISTS (SELECT 1 FROM calendar_connections WHERE user_id = item.user_id AND google_subject IS NOT NULL) THEN
        INSERT INTO google_sync_jobs(user_id, resource_type, resource_id)
        VALUES (item.user_id, TG_ARGV[0], item.id)
        ON CONFLICT (user_id, resource_type, resource_id) DO UPDATE
        SET pending = TRUE, attempts = 0, next_attempt = NOW(), last_error = NULL;
    END IF;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS tasks_google_sync ON tasks;
CREATE TRIGGER tasks_google_sync AFTER INSERT OR UPDATE OR DELETE ON tasks
FOR EACH ROW EXECUTE FUNCTION enqueue_google_sync('task');
DROP TRIGGER IF EXISTS events_google_sync ON events;
CREATE TRIGGER events_google_sync AFTER INSERT OR UPDATE OR DELETE ON events
FOR EACH ROW EXECUTE FUNCTION enqueue_google_sync('event');
COMMIT;
