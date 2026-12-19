CREATE TABLE `vector_document` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`document_id` text NOT NULL,
	`chunk_id` text NOT NULL,
	`embedding` blob NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "vector_document_embedding" CHECK(typeof("vector_document"."embedding") = 'blob' and length("vector_document"."embedding") = 4096)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vector_document_user_id_document_id_chunk_id_unique` ON `vector_document` (`user_id`,`document_id`,`chunk_id`);--> statement-breakpoint
CREATE TABLE `vector_provider` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`base_url` text NOT NULL,
	`model` text DEFAULT 'Qwen3-Embedding-8B' NOT NULL,
	`encrypted_api_key` text NOT NULL,
	`priority` integer NOT NULL,
	`timeout_ms` integer DEFAULT 8000 NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`cooldown_until` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT "vector_provider_url" CHECK("vector_provider"."base_url" glob 'https://*'),
	CONSTRAINT "vector_provider_priority" CHECK("vector_provider"."priority" >= 1 and "vector_provider"."priority" <= 1000),
	CONSTRAINT "vector_provider_timeout" CHECK("vector_provider"."timeout_ms" between 1000 and 30000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vector_provider_priority_unique` ON `vector_provider` (`priority`);--> statement-breakpoint
CREATE TABLE `vector_request` (
	`user_id` text NOT NULL,
	`request_id` text NOT NULL,
	`period_id` text NOT NULL,
	`digest` text NOT NULL,
	`operation` text NOT NULL,
	`state` text NOT NULL,
	`input_characters` integer NOT NULL,
	`input_rate` integer NOT NULL,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	PRIMARY KEY(`user_id`, `request_id`),
	FOREIGN KEY (`user_id`,`period_id`) REFERENCES `ai_period`(`user_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "vector_request_digest" CHECK(typeof("vector_request"."digest") = 'text' and length(cast("vector_request"."digest" as blob)) = 64 and length("vector_request"."digest") = 64 and "vector_request"."digest" not glob '*[^0-9a-f]*'),
	CONSTRAINT "vector_request_units" CHECK("vector_request"."input_characters" between 1 and 1000000 and "vector_request"."input_rate" between 1 and 1000000),
	CONSTRAINT "vector_request_state" CHECK(("vector_request"."state" = 'reserved' and "vector_request"."finished_at" is null) or ("vector_request"."state" in ('settled','released') and "vector_request"."finished_at" is not null))
);
--> statement-breakpoint
CREATE INDEX `vector_request_state_time` ON `vector_request` (`state`,`created_at`);--> statement-breakpoint
CREATE TABLE `vector_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`input_rate` integer NOT NULL,
	CONSTRAINT "vector_settings_singleton" CHECK("vector_settings"."id" = 1),
	CONSTRAINT "vector_settings_rate" CHECK("vector_settings"."input_rate" between 1 and 1000000)
);
