-- AlterTable
ALTER TABLE "Settings" ADD COLUMN     "autoSheet" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "partnerStockLimit" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "ProductionIssue" (
    "id" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "productId" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "canMake" DECIMAL(12,3),
    "createdById" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" TEXT,
    "resolution" TEXT,

    CONSTRAINT "ProductionIssue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProductionIssue_date_idx" ON "ProductionIssue"("date");

-- AddForeignKey
ALTER TABLE "ProductionIssue" ADD CONSTRAINT "ProductionIssue_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
