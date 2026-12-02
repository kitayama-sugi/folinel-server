CREATE TABLE `library_folder` (
	`user_id` text NOT NULL,
	`id` text NOT NULL,
	`parent_id` text,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`version` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`user_id`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`parent_id`) REFERENCES `library_folder`(`user_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "library_folder_id" CHECK(typeof("library_folder"."id") = 'text' and length(cast("library_folder"."id" as blob)) = 36
    and substr("library_folder"."id", 9, 1) = '-' and substr("library_folder"."id", 14, 1) = '-'
    and substr("library_folder"."id", 19, 1) = '-' and substr("library_folder"."id", 24, 1) = '-'
    and length(replace("library_folder"."id", '-', '')) = 32
    and replace("library_folder"."id", '-', '') not glob '*[^0-9a-f]*'),
	CONSTRAINT "library_folder_parent" CHECK("library_folder"."parent_id" is null or "library_folder"."parent_id" <> "library_folder"."id"),
	CONSTRAINT "library_folder_name_length" CHECK(length("library_folder"."name") between 1 and 128 and instr("library_folder"."name", char(0)) = 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `library_folder_root_name` ON `library_folder` (`user_id`,`name_key`) WHERE "library_folder"."parent_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `library_folder_child_name` ON `library_folder` (`user_id`,`parent_id`,`name_key`) WHERE "library_folder"."parent_id" is not null;