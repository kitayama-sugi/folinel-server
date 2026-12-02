-- 安装凭据哈希及设备关联只能由服务端访问，不能让客户端直连伪造登录名额。
REVOKE ALL PRIVILEGES ON TABLE public.login_device FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE
  client_role text;
BEGIN
  FOREACH client_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = client_role) THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE public.login_device FROM %I',
        client_role
      );
    END IF;
  END LOOP;
END;
$$;
