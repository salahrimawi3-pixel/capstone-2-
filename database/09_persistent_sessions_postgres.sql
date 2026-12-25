BEGIN;
CREATE TABLE IF NOT EXISTS public.app_sessions (
  sid_hash VARCHAR(64) PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES public.users(user_id) ON DELETE CASCADE,
  session_data TEXT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS app_sessions_expiry_idx ON public.app_sessions(expires_at_ms);
CREATE INDEX IF NOT EXISTS app_sessions_user_idx ON public.app_sessions(user_id);
ALTER TABLE public.app_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.app_sessions FROM PUBLIC, anon, authenticated;
COMMIT;
