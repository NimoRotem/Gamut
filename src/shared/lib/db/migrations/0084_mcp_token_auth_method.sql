ALTER TABLE `remote_mcp_servers` ADD `oauth_token_auth_method` text;--> statement-breakpoint
ALTER TABLE `remote_mcp_servers` ADD `oauth_revocation_endpoint` text;--> statement-breakpoint
ALTER TABLE `remote_mcp_servers` ADD `oauth_revocation_auth_method` text;--> statement-breakpoint
ALTER TABLE `remote_mcp_servers` ADD `oauth_issuer` text;--> statement-breakpoint
ALTER TABLE `remote_mcp_servers` ADD `oauth_pending_flow_id` text;