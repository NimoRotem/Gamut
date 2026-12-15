CREATE TABLE `session_waits` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`waiter_key` text NOT NULL,
	`on_key` text NOT NULL,
	`data` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `session_waits_on_idx` ON `session_waits` (`kind`,`on_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_waits_edge_unique` ON `session_waits` (`waiter_key`,`kind`,`on_key`);