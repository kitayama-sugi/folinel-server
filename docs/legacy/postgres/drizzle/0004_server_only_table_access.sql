-- 应用表只通过服务端数据库连接访问，不允许绕过业务 API 直接读写。
REVOKE ALL PRIVILEGES ON TABLE
  public.account, public.audit_event, public.blocked_email_domain,
  public.session, public."user", public.verification
FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE
  client_role text;
BEGIN
  FOREACH client_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']
  LOOP
    -- 普通 PostgreSQL 不一定存在 Supabase 角色，不创建或修改系统角色。
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = client_role) THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE public.account, public.audit_event, public.blocked_email_domain, public.session, public."user", public.verification FROM %I',
        client_role
      );
    END IF;
  END LOOP;
END;
$$;
