-- 会员与兑换码数据只能由服务端访问，不能让客户端直连绕过核销事务。
REVOKE ALL PRIVILEGES ON TABLE
  public.membership, public.redemption_code, public.membership_point_grant
FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE
  client_role text;
BEGIN
  FOREACH client_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = client_role) THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE public.membership, public.redemption_code, public.membership_point_grant FROM %I',
        client_role
      );
    END IF;
  END LOOP;
END;
$$;
