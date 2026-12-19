CREATE TABLE `site_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`releases` text NOT NULL,
	`pricing` text NOT NULL,
	CONSTRAINT "site_settings_singleton" CHECK("site_settings"."id" = 1),
	CONSTRAINT "site_settings_revision" CHECK(typeof("site_settings"."revision") = 'integer' and "site_settings"."revision" > 0),
	CONSTRAINT "site_settings_releases" CHECK(json_type("site_settings"."releases") = 'object'),
	CONSTRAINT "site_settings_pricing" CHECK(json_type("site_settings"."pricing") = 'object')
);
