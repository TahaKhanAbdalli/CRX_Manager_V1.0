## 2026-12-14 — A quote expires at the end of its own season

Migration `20270428100000_quote_expiry_own_season` (not applied). A quote rolled over to a later season used to be
sent with an expiry at the end of the season the send fell in (9/30/2027 for a 2028 booking sent in December 2026),
so a blend-ticket or field-application invoice dated in the target season billed list price and the booking-expiry
job could release its holds early. The send step (`_create_quote_version_owner_impl`) now uses the end of the
quote's own season when that is later than today's; a picked date still wins. Quote Builder's Expires box, header
and draft PDF show the same date (`quoteSeasonEnd` in `src/utils/season.ts`). No rows change (production had 0
quotes with a season on 2026-12-13). Rollback: `scripts/smoke/quote-expiry-own-season-reverse.sql`.
Contract: `docs/plans/2026-12-14-quote-expiry-own-season-CONTRACT.md`. Rule: Mason 2026-12-10 on #3409.
