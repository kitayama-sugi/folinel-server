CREATE TABLE `alert_channel` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`enabled` integer NOT NULL,
	`min_level` text NOT NULL,
	`config_json` text NOT NULL,
	`encrypted_secret` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT "alert_channel_id" CHECK(typeof("alert_channel"."id") = 'text' and length(cast("alert_channel"."id" as blob)) = 36
    and substr("alert_channel"."id", 9, 1) = '-' and substr("alert_channel"."id", 14, 1) = '-'
    and substr("alert_channel"."id", 19, 1) = '-' and substr("alert_channel"."id", 24, 1) = '-'
    and length(replace("alert_channel"."id", '-', '')) = 32
    and replace("alert_channel"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "alert_channel_name" CHECK(length(trim("alert_channel"."name")) between 1 and 80),
	CONSTRAINT "alert_channel_kind" CHECK("alert_channel"."kind" in ('feishu','dingtalk','wecom','telegram','discord','slack','webhook','email')),
	CONSTRAINT "alert_channel_enabled" CHECK("alert_channel"."enabled" in (0,1)),
	CONSTRAINT "alert_channel_min_level" CHECK("alert_channel"."min_level" in ('warn','crit')),
	CONSTRAINT "alert_channel_config" CHECK(json_type("alert_channel"."config_json") = 'object'),
	CONSTRAINT "alert_channel_time" CHECK(typeof("alert_channel"."created_at") = 'integer' and "alert_channel"."created_at" between -8640000000000000 and 8640000000000000 and typeof("alert_channel"."updated_at") = 'integer' and "alert_channel"."updated_at" between -8640000000000000 and 8640000000000000 and "alert_channel"."updated_at" >= "alert_channel"."created_at")
);
--> statement-breakpoint
CREATE TABLE `alert_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`enabled` integer NOT NULL,
	`cooldown_seconds` integer DEFAULT 900 NOT NULL,
	`notify_recovery` integer DEFAULT true NOT NULL,
	CONSTRAINT "alert_settings_singleton" CHECK("alert_settings"."id" = 1),
	CONSTRAINT "alert_settings_revision" CHECK(typeof("alert_settings"."revision") = 'integer' and "alert_settings"."revision" > 0),
	CONSTRAINT "alert_settings_enabled" CHECK("alert_settings"."enabled" in (0,1)),
	CONSTRAINT "alert_settings_cooldown" CHECK(typeof("alert_settings"."cooldown_seconds") = 'integer' and "alert_settings"."cooldown_seconds" between 60 and 86400),
	CONSTRAINT "alert_settings_recovery" CHECK("alert_settings"."notify_recovery" in (0,1))
);
--> statement-breakpoint
CREATE TABLE `backup_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`enabled` integer NOT NULL,
	`provider` text NOT NULL,
	`endpoint` text NOT NULL,
	`region` text NOT NULL,
	`bucket` text NOT NULL,
	`prefix` text NOT NULL,
	`force_path_style` integer DEFAULT true NOT NULL,
	`encrypted_access_key_id` text NOT NULL,
	`encrypted_secret_access_key` text NOT NULL,
	`access_key_hint` text DEFAULT '' NOT NULL,
	`encryption_enabled` integer DEFAULT false NOT NULL,
	`encrypted_passphrase` text,
	`interval_hours` integer DEFAULT 24 NOT NULL,
	`retention_days` integer DEFAULT 14 NOT NULL,
	`retention_max_count` integer DEFAULT 30 NOT NULL,
	CONSTRAINT "backup_settings_singleton" CHECK("backup_settings"."id" = 1),
	CONSTRAINT "backup_settings_revision" CHECK(typeof("backup_settings"."revision") = 'integer' and "backup_settings"."revision" > 0),
	CONSTRAINT "backup_settings_enabled" CHECK("backup_settings"."enabled" in (0,1)),
	CONSTRAINT "backup_settings_provider" CHECK("backup_settings"."provider" in ('r2','oss','cos','s3','minio','custom')),
	CONSTRAINT "backup_settings_endpoint" CHECK("backup_settings"."endpoint" glob 'https://*'),
	CONSTRAINT "backup_settings_path_style" CHECK("backup_settings"."force_path_style" in (0,1)),
	CONSTRAINT "backup_settings_encryption" CHECK("backup_settings"."encryption_enabled" in (0,1)),
	CONSTRAINT "backup_settings_interval" CHECK(typeof("backup_settings"."interval_hours") = 'integer' and "backup_settings"."interval_hours" between 1 and 168),
	CONSTRAINT "backup_settings_retention_days" CHECK(typeof("backup_settings"."retention_days") = 'integer' and "backup_settings"."retention_days" between 1 and 365),
	CONSTRAINT "backup_settings_retention_count" CHECK(typeof("backup_settings"."retention_max_count") = 'integer' and "backup_settings"."retention_max_count" between 1 and 200)
);
