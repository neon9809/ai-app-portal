CREATE TABLE `app_groups` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`sort` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `app_groups_name_unique` ON `app_groups` (`name`);--> statement-breakpoint
CREATE TABLE `user_pinned_apps` (
	`user_id` integer NOT NULL,
	`app_id` text NOT NULL,
	`sort` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `app_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`app_id`) REFERENCES `apps`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `user_pinned_apps_user_idx` ON `user_pinned_apps` (`user_id`,`sort`,`created_at`);--> statement-breakpoint
CREATE TABLE `user_recent_apps` (
	`user_id` integer NOT NULL,
	`app_id` text NOT NULL,
	`last_used_at` integer NOT NULL,
	`use_count` integer DEFAULT 1 NOT NULL,
	PRIMARY KEY(`user_id`, `app_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`app_id`) REFERENCES `apps`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `user_recent_apps_user_idx` ON `user_recent_apps` (`user_id`,`last_used_at`);--> statement-breakpoint
ALTER TABLE `apps` ADD `group_id` integer REFERENCES app_groups(id);