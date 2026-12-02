-- 最新通知版本只能由服务端按当前账号递增，客户端不能直连制造或重置版本。
REVOKE ALL PRIVILEGES ON TABLE public.sync_notification_state FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE
  client_role text;
BEGIN
  FOREACH client_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = client_role) THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE public.sync_notification_state FROM %I',
        client_role
      );
    END IF;
  END LOOP;
END;
$$;
