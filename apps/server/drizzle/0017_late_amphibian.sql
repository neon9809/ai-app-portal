CREATE TABLE `app_releases` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`app_id` text NOT NULL,
	`release_id` text NOT NULL,
	`declared_version` text DEFAULT '0.0.0' NOT NULL,
	`manifest_json` text NOT NULL,
	`signature_status` text,
	`created_by` integer,
	`is_current` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `apps`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `app_releases_app_rel_uq` ON `app_releases` (`app_id`,`release_id`);--> statement-breakpoint
CREATE INDEX `app_releases_app_idx` ON `app_releases` (`app_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `browser_trusts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`token_hash` text NOT NULL,
	`prev_token_hash` text,
	`rotated_at` integer,
	`user_id` integer NOT NULL,
	`verify_history_json` text DEFAULT '[]' NOT NULL,
	`tier` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer NOT NULL,
	`idle_expires_at` integer NOT NULL,
	`max_expires_at` integer NOT NULL,
	`user_agent` text,
	`ip` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `browser_trusts_token_hash_unique` ON `browser_trusts` (`token_hash`);--> statement-breakpoint
CREATE INDEX `browser_trusts_user_idx` ON `browser_trusts` (`user_id`);--> statement-breakpoint
CREATE INDEX `browser_trusts_prev_token_idx` ON `browser_trusts` (`prev_token_hash`);--> statement-breakpoint
CREATE TABLE `user_pats` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`name` text NOT NULL,
	`token_prefix` text NOT NULL,
	`token_hash` text NOT NULL,
	`scopes` text DEFAULT 'mcp:publish' NOT NULL,
	`last_used_at` integer,
	`last_ip` text,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_pats_token_hash_unique` ON `user_pats` (`token_hash`);--> statement-breakpoint
CREATE INDEX `user_pats_user_idx` ON `user_pats` (`user_id`);--> statement-breakpoint
ALTER TABLE `oidc_states` ADD `next_path` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `trust_id` integer;