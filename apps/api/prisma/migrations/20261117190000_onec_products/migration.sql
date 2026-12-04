-- Справочник товаров 1С для привязки товаров BULO
CREATE TABLE "OneCProduct" (
    "oneCId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "category" TEXT,
    "measure" TEXT,
    "price" DECIMAL(12,2),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OneCProduct_pkey" PRIMARY KEY ("oneCId")
);
