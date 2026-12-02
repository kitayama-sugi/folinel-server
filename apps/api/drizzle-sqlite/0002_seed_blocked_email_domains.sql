-- 仅初始化默认规则；后续启动或重复迁移不覆盖管理员配置。
INSERT INTO `blocked_email_domain` (`domain`) VALUES
  ('outlook.com'),
  ('hotmail.com'),
  ('live.com')
ON CONFLICT (`domain`) DO NOTHING;
