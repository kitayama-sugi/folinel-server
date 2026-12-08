CREATE INDEX `session_expiry_idx` ON `session` (`expires_at`,`id`);--> statement-breakpoint
CREATE INDEX `verification_expiry_idx` ON `verification` (`expires_at`,`id`);