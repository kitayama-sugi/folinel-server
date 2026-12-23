ALTER TABLE `ai_provider` ADD `cooldown_until` integer;--> statement-breakpoint
ALTER TABLE `ai_provider` ADD `paused` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `ai_settings` ADD `input_rate` integer;--> statement-breakpoint
ALTER TABLE `ai_settings` ADD `output_rate` integer;--> statement-breakpoint
ALTER TABLE `ai_settings` ADD `max_input` integer DEFAULT 50000 NOT NULL;--> statement-breakpoint
ALTER TABLE `ai_settings` ADD `max_output` integer DEFAULT 8000 NOT NULL;--> statement-breakpoint
ALTER TABLE `ai_settings` ADD `concurrency` integer DEFAULT 2 NOT NULL;--> statement-breakpoint
CREATE INDEX `ai_request_active` ON `ai_request` (`created_at`,`user_id`) WHERE "ai_request"."state" = 'reserved';--> statement-breakpoint
CREATE INDEX `ai_request_active_user` ON `ai_request` (`user_id`) WHERE "ai_request"."state" = 'reserved';