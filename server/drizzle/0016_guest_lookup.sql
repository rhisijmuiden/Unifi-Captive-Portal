CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
ALTER TABLE "portal_settings" ALTER COLUMN "auth" SET DEFAULT '{"methods":["free"],"emailName":"optional","emailPhone":"off","marketingOptIn":false,"welcomeMail":false,"paymentEmail":"required","approvers":[],"approvalRemember":true,"emailVerify":false,"emailVerifyMinutes":10}'::jsonb;--> statement-breakpoint
ALTER TABLE "guest_sessions" ADD COLUMN "email_verify_token_hash" text;--> statement-breakpoint
ALTER TABLE "guest_sessions" ADD COLUMN "email_verify_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "guest_sessions" ADD COLUMN "email_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "guest_sessions" ADD COLUMN "email_verify_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "guest_sessions" ADD COLUMN "email_verify_sent_count" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "guest_sessions_mac_idx" ON "guest_sessions" USING btree ("tenant_id","client_mac");--> statement-breakpoint
CREATE INDEX "guest_sessions_search_idx" ON "guest_sessions" USING gin (lower(coalesce("name", '') || ' ' || coalesce("email", '') || ' ' || coalesce("phone", '') || ' ' || replace("client_mac", ':', '')) gin_trgm_ops);--> statement-breakpoint
ALTER TABLE "guest_sessions" ADD CONSTRAINT "guest_sessions_email_verify_token_hash_unique" UNIQUE("email_verify_token_hash");