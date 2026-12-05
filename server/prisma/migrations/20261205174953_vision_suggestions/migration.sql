-- CreateTable
CREATE TABLE "VisionJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "storeId" TEXT NOT NULL,
    "itemId" TEXT,
    "photoIds" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttempt" DATETIME,
    "provider" TEXT NOT NULL,
    "model" TEXT,
    "suggestion" TEXT,
    "outcome" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "costMicros" INTEGER,
    "error" TEXT,
    "createdById" TEXT,
    "activeRole" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME,
    "finishedAt" DATETIME
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Store" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "location" TEXT,
    "itemPrefix" TEXT NOT NULL DEFAULT 'TBX',
    "itemStartNumber" INTEGER NOT NULL DEFAULT 1,
    "autoDonate" BOOLEAN NOT NULL DEFAULT false,
    "visionEnabled" BOOLEAN NOT NULL DEFAULT false,
    "visionModel" TEXT NOT NULL DEFAULT 'claude-haiku-5-5',
    "visionMonthlyCapCents" INTEGER DEFAULT 2000,
    "visionFieldStyle" TEXT NOT NULL DEFAULT 'STANDARD',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_Store" ("autoDonate", "createdAt", "id", "itemPrefix", "itemStartNumber", "location", "name") SELECT "autoDonate", "createdAt", "id", "itemPrefix", "itemStartNumber", "location", "name" FROM "Store";
DROP TABLE "Store";
ALTER TABLE "new_Store" RENAME TO "Store";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "VisionJob_storeId_status_createdAt_idx" ON "VisionJob"("storeId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "VisionJob_storeId_createdAt_idx" ON "VisionJob"("storeId", "createdAt");

-- CreateIndex
CREATE INDEX "VisionJob_itemId_idx" ON "VisionJob"("itemId");
