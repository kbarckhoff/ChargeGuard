-- Realization by payer class (Dec 2026).
-- 1. The Revenue & Usage file can come one row per charge code per payer, with
--    Payer and Financial Class on each row.
-- 2. Each finding keeps its gross split by payer class (charges) and payment
--    dollars, so Start Here can recompute net from the client's rates.
-- Safe to run more than once.
alter table charge_usage add column if not exists payer_name text;
alter table charge_usage add column if not exists financial_class text;
alter table findings add column if not exists gross_by_payer jsonb;
