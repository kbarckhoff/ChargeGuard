-- Rule library: re-validate a rule only when the rule itself changed.
-- validated_sig   the rule's signature when it was validated (its definition plus
--                 the reference structure it relies on, e.g. the OPPS status
--                 indicators). After a reference refresh, a validated rule goes
--                 back to Not validated only if today's signature differs.
-- recheck_reason  why a rule was moved back to Not validated (shown in the library).
-- Safe to run more than once. ChargeGuard ignores the new columns.

alter table rule_sources add column if not exists validated_sig text;
alter table rule_sources add column if not exists recheck_reason text;

select count(*) filter (where status = 'validated') as validated_rules,
       count(*) filter (where validated_sig is not null) as with_signature
from rule_sources;
