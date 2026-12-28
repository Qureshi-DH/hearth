ALTER TABLE "sessions" ADD COLUMN "update_asked_for" text;--> statement-breakpoint
ALTER TABLE "sos_alerts" ADD COLUMN "reason" text DEFAULT 'sos' NOT NULL;--> statement-breakpoint
ALTER TABLE "sos_alerts" ADD COLUMN "reminded_at" timestamp with time zone;--> statement-breakpoint
-- Crash alerts already in the table say so only in the app's fixed note.
UPDATE "sos_alerts" SET "reason" = 'incident' WHERE "note" = 'Possible collision detected automatically. No answer from the phone.';
