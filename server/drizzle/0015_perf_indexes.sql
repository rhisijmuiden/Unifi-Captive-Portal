CREATE INDEX "console_devices_site_idx" ON "console_devices" USING btree ("console_site_id");--> statement-breakpoint
CREATE INDEX "console_devices_tenant_idx" ON "console_devices" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "console_sites_tenant_idx" ON "console_sites" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "consoles_tenant_idx" ON "consoles" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "consoles_fabric_idx" ON "consoles" USING btree ("fabric_id");--> statement-breakpoint
CREATE INDEX "guest_sessions_site_idx" ON "guest_sessions" USING btree ("console_site_id");--> statement-breakpoint
CREATE INDEX "guest_sessions_online_idx" ON "guest_sessions" USING btree ("tenant_id","access_until") WHERE "guest_sessions"."status" = 'authorized';--> statement-breakpoint
CREATE INDEX "hostnames_tenant_idx" ON "hostnames" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "hostnames_status_idx" ON "hostnames" USING btree ("status");--> statement-breakpoint
CREATE INDEX "media_tenant_idx" ON "media" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "payment_packages_tenant_idx" ON "payment_packages" USING btree ("tenant_id","sort_order");--> statement-breakpoint
CREATE INDEX "payments_status_idx" ON "payments" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "unifi_fabrics_tenant_idx" ON "unifi_fabrics" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "user_tokens_user_idx" ON "user_tokens" USING btree ("user_id");