-- Colored Tag Mode (2026-12-05, 0.2.6): separate shopper and consignor markdown
-- schedules for live consignments (src/services/coloredTags.service.ts). Off by default;
-- with it off nothing changes. Sale.consignorPrice is what the consignor's split was
-- figured on when it differs from salePrice; Sale.listPrice is the tag price at checkout.

-- AlterTable
ALTER TABLE "Store" ADD COLUMN "coloredTagMode" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Store" ADD COLUMN "shopperMarkdowns" TEXT;
ALTER TABLE "Store" ADD COLUMN "consignorMarkdowns" TEXT;

-- AlterTable
ALTER TABLE "Sale" ADD COLUMN "consignorPrice" REAL;
ALTER TABLE "Sale" ADD COLUMN "listPrice" REAL;
