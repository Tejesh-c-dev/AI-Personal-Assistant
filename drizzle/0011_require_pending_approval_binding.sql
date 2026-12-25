-- Close any unbound proposals inserted by older instances after migration 0010.
-- Install the guard first so no new unbound pending row can race validation.
ALTER TABLE "google_write_approvals"
  ADD CONSTRAINT "google_write_approvals_pending_binding_check"
  CHECK ("status" <> 'pending' OR ("identity_id" IS NOT NULL AND "connection_id" IS NOT NULL)) NOT VALID;
--> statement-breakpoint
UPDATE "google_write_approvals"
SET "status" = 'rejected', "consumed_at" = COALESCE("consumed_at", now())
WHERE "status" = 'pending' AND ("identity_id" IS NULL OR "connection_id" IS NULL);
--> statement-breakpoint
ALTER TABLE "google_write_approvals"
  VALIDATE CONSTRAINT "google_write_approvals_pending_binding_check";
