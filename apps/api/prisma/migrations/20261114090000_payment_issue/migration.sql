-- Оплата не найдена: причина, которую видит покупатель
ALTER TABLE "Order" ADD COLUMN "paymentIssue" TEXT;
