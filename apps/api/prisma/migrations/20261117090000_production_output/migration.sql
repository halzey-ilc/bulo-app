-- Выпуск цеха и резерв партнёрских заказов
ALTER TYPE "OneCDocType" ADD VALUE IF NOT EXISTS 'OUTPUT';

ALTER TABLE "Order" ADD COLUMN "reservedAt" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN "late" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "Settings" ADD COLUMN "paymentDeadline" TEXT NOT NULL DEFAULT '21:00';
ALTER TABLE "Settings" ALTER COLUMN "cutoffTime" SET DEFAULT '20:00';
-- приём заказов теперь до 20:00
UPDATE "Settings" SET "cutoffTime" = '20:00' WHERE "cutoffTime" = '16:00';

CREATE TABLE "ProductionOutput" (
    "id" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "productId" TEXT NOT NULL,
    "qty" DECIMAL(12,3) NOT NULL,
    "postedQty" DECIMAL(12,3) NOT NULL DEFAULT 0,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ProductionOutput_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductionOutput_date_productId_key" ON "ProductionOutput"("date", "productId");
CREATE INDEX "ProductionOutput_date_idx" ON "ProductionOutput"("date");
ALTER TABLE "ProductionOutput" ADD CONSTRAINT "ProductionOutput_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- уже подтверждённые партнёрские заказы считаем зарезервированными
UPDATE "Order" SET "reservedAt" = COALESCE("confirmedAt", "createdAt")
WHERE "channel" = 'PARTNER' AND "status" NOT IN ('REJECTED', 'CANCELLED');
