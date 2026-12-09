ALTER TABLE "cloudrop_files" ADD COLUMN "file_metadata" text;--> statement-breakpoint
ALTER TABLE "cloudrop_files" ADD COLUMN "confirm_retry_until" timestamp(3) with time zone;--> statement-breakpoint
CREATE INDEX "cloudrop_files_status_confirm_retry_until_idx" ON "cloudrop_files" ("status","confirm_retry_until") WHERE "confirm_retry_until" IS NOT NULL;