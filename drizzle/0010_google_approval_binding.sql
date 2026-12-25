ALTER TABLE "google_accounts" ADD COLUMN "connection_id" uuid NOT NULL DEFAULT gen_random_uuid();
--> statement-breakpoint
ALTER TABLE "google_write_approvals"
  ADD COLUMN "identity_id" uuid,
  ADD COLUMN "connection_id" uuid;
--> statement-breakpoint
-- Historical rows cannot prove which identity originally authorized a proposal.
-- Preserve the records and close outstanding requests without executing them.
UPDATE "google_write_approvals"
SET "status" = 'rejected', "consumed_at" = COALESCE("consumed_at", now())
WHERE "status" = 'pending' AND "connection_id" IS NULL;
