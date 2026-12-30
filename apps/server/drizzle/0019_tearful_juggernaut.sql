ALTER TABLE `app_releases` ADD `signature_key_id` text;--> statement-breakpoint
ALTER TABLE `apps` ADD `signature_key_id` text;--> statement-breakpoint
ALTER TABLE `apps` ADD `sandbox_direct_net` text;--> statement-breakpoint
ALTER TABLE `apps` ADD `sandbox_direct_net_require_sig` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `trusted_signing_keys` ADD `allow_direct_net` integer DEFAULT false NOT NULL;