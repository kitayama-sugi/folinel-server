CREATE TABLE `ai_provider` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`base_url` text NOT NULL,
	`model` text NOT NULL,
	`encrypted_api_key` text NOT NULL,
	`priority` integer NOT NULL,
	`timeout_ms` integer NOT NULL,
	`enabled` integer NOT NULL,
	CONSTRAINT "ai_provider_id" CHECK(typeof("ai_provider"."id") = 'text' and length(cast("ai_provider"."id" as blob)) = 36
    and substr("ai_provider"."id", 9, 1) = '-' and substr("ai_provider"."id", 14, 1) = '-'
    and substr("ai_provider"."id", 19, 1) = '-' and substr("ai_provider"."id", 24, 1) = '-'
    and length(replace("ai_provider"."id", '-', '')) = 32
    and replace("ai_provider"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "ai_provider_url" CHECK("ai_provider"."base_url" glob 'https://*'),
	CONSTRAINT "ai_provider_priority" CHECK("ai_provider"."priority" between 1 and 1000),
	CONSTRAINT "ai_provider_timeout" CHECK("ai_provider"."timeout_ms" between 1000 and 30000),
	CONSTRAINT "ai_provider_enabled" CHECK("ai_provider"."enabled" in (0,1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ai_provider_base_url_unique` ON `ai_provider` (`base_url`);--> statement-breakpoint
CREATE UNIQUE INDEX `ai_provider_priority_unique` ON `ai_provider` (`priority`);--> statement-breakpoint
CREATE TABLE `ai_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`enabled` integer NOT NULL,
	`model` text NOT NULL,
	CONSTRAINT "ai_settings_singleton" CHECK("ai_settings"."id" = 1),
	CONSTRAINT "ai_settings_revision" CHECK(typeof("ai_settings"."revision") = 'integer' and "ai_settings"."revision" > 0),
	CONSTRAINT "ai_settings_model" CHECK(length("ai_settings"."model") between 1 and 128),
	CONSTRAINT "ai_settings_enabled" CHECK("ai_settings"."enabled" in (0,1))
);
