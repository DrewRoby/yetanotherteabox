-- Per-store consignment period (2026-12-05, 0.2.6), replacing the fixed CONSIGNMENT_DAYS
-- = 90. Drives auto-donate, flip-to-store, Inventory Audit's "expired" and Colored Tag
-- Mode's return to full price. Default 90 keeps every existing store where it was;
-- Hidden Treasures uses 120 (set in Settings > Store, config.env or store.yaml).

-- AlterTable
ALTER TABLE "Store" ADD COLUMN "consignmentDays" INTEGER NOT NULL DEFAULT 90;
