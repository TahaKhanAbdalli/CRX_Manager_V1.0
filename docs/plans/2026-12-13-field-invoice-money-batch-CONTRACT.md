# Field-application invoice save: money batch — behavior contract

Issues #2776, #2906, #2907, #3247, #3249, #3252, #3253. Read at `origin/staging` 7846bdc97e (2026-12-13).

## Facts (with source)

- The standalone field-application invoice Save is `save_field_app_invoice` (wrapper, newest body `20270228200000`) → `_save_field_app_invoice_replay_impl_20261015` → `_save_field_app_invoice_impl_20260714` (newest body `20270419190000`). Live md5s match those files (read-only, 2026-12-13: impl `282f308e…`, wrapper `397f1c5c…`).
- Live 2026-12-13 (read-only): 0 field-application invoices of any status, so 0 drafts, 0 groups, 0 manual-price lines with a changed sold unit.
- The writer deletes and rebuilds every line, location and share row of the invoice (or the whole group) on each Save (`20270419190000` lines 171-185, 780-814). Every rebuild gives `field_app_locations` new ids.
- Billed chemical lines take `cost_cents` from what reaches the writer (`v_unit_cost := v_entered_cost`, line 601). For an admin that is the request as sent (the screen sends `product.current_cost` when a product is picked and the stored `cost_cents` on reload). For a rep, `_save_field_app_invoice_replay_impl_20261015` first replaces each line's cost with the same product's cost already on the invoice or group, else the catalog cost (`_cost_step2_field_app_chemicals`, live body read 2026-12-13). So an admin can book any cost, and a rep's draft keeps the first cost forever.
- Grower-share chemical lines already ignore the typed cost for product lines and use the product's current cost per sold unit; a no-product line keeps an admin's typed cost, anyone else's books 0 (KI-156, Mason 2026-11-16, lines 479-486).
- A blank rate becomes 0 and the line is skipped by `CONTINUE` (lines 408, 442-444).
- `total_applied` is `ROUND(applied, 4)` in the rate unit with no zero check (lines 545, 653); the sold-unit quantity already refuses a positive amount that rounds to 0 (line 624).
- `convert_to_gl_lb` has no gram or milligram case, so GL/LB is NULL for those rate units (`20261229160000`).
- Each payer's sold-unit quantity is rounded to 4 places on its own (line 627). Split acres already add up: floor to the hundredth, leftovers to the largest remainders, primary payer first, then customer id (`20270419190200`, Mason 2026-12-06).
- A manual price is sent with the line's `unit_size` (the sold unit stored when it was typed); the writer prices it per the product's current `inventory_unit` without comparing (lines 557-567, 647).

## Outcome and authority

Unchanged: active admin or sales rep; the wrapper's existing actor, role, wrong-editor and lock checks. Changes, all inside the existing writer and wrapper (one new migration re-emitting both, plus the screen):

1. **#2776 cost from server.** A billed product line's cost is the product's current cost per its sold unit, read under the existing `FOR SHARE` lock; the request's `cost_cents` is ignored for product lines. A no-product line keeps the grower-share rule: an admin's typed cost stands, anyone else's books 0 (the screen sends 0 for custom lines today). (Mason 2026-12-13: catalog cost at each Save.)
2. **#2906 stale tab.** For an existing invoice the screen sends `p_invoice.expected_location_ids` (sorted ids of the field rows it loaded). Under the rebuild locks the wrapper compares them to the current rows of the invoice or its group and refuses with `FIELD_APP_DRAFT_CHANGED` ("This draft changed. Reload the invoice before saving again.") before any write. A save returns `saved_location_ids`, stored in its receipt, which the screen uses as its new version (so the Applied Info and billing writes after Save do not invalidate it). A request without the field (an app tab opened before the deploy) saves as today. A retry of a finished save returns its receipt; if the draft was rebuilt since, the receipt is marked `draft_superseded` and the screen stops with the reload message instead of writing Applied Info and billing on top.
3. **#2907 blank/zero rate.** Any chemical line whose rate is missing, not a number, NaN, zero or negative refuses the whole save with `FIELD_APP_CHEMICAL_RATE_REQUIRED` naming the product. The screen checks first; a blank placeholder line (no product, no name, no rate) is not sent.
4. **#3247 tiny applied amount.** A positive applied amount that rounds to 0.0000 in the rate unit refuses with `FIELD_APP_UNIT_AMOUNT_TOO_SMALL` ("too small to record in <unit>; enter the rate in a smaller unit"), as the sold-unit check already does.
5. **#3249 GL/LB for metric.** A dry line with a gram or milligram rate stores its pound equivalent, converted from the stored applied amount with the writer's own converter, unit `LB`.
6. **#3253 split rounding.** Per chemical, each payer's exact sold-unit quantity is floored to 4 places and the leftover ten-thousandths go to the largest remainders (primary payer first, then customer id), the same rule as split acres. The payers' quantities add up to the rounded field total. A single payer bills exactly as today. Grower-share ($0) lines keep their own rounding (cost only).
7. **#3252 sold unit changed (Mason 2026-12-13: convert).** A manual price on a product line whose sent `unit_size` differs from the product's current sold unit is converted to a price per the current sold unit (price per old unit x old units in one new unit, rounded to the nearest whole cent; e.g. $1.00/oz becomes $128.00/gal). Units that do not convert, or a positive price that converts to 0 cents, refuse with `FIELD_APP_PRICE_UNIT_CHANGED` naming both units. On load the screen applies the same conversion, shows the new unit and price, and tells the user which lines were converted, so what is saved is what they saw.

Locators only: invoice id, field ids, product ids. Server derives: actor, payers, prices (quote/tier), cost, quantities, the version check.

## State and failure

- One transaction per Save; any refusal leaves the earlier draft untouched. Applied Info and billing remain separate calls after Save (unchanged).
- Existing rows: none live. Old app tabs: blank rates and unit-changed manual prices now refuse with a plain message; stale-tab protection needs the new screen.
- Timing: double click → one in-flight save (unchanged). Retry after timeout → receipt replay (unchanged) plus `draft_superseded`. Two users → the second save from an older load is refused. Lost reply then edit → the follow-up save sends the receipt's `saved_location_ids`, so a third party's save in between is not overwritten.

## Delivery

Database first: one PR with the migration (works with the deployed app; old screens still save). Screen PR merges after it is live. Recovery: a reviewed migration re-emitting the two pinned prior bodies.

## Proof cases (local Supabase, test data, as an authenticated rep and admin)

1. Rep re-saves a draft sending cost 0 / a made-up cost → product line cost = catalog cost per sold unit; job/invoice cost unchanged by the request.
2. Tab A and B load; A saves; B saves → B refused, A's lines intact. Same for a split group (save from the other member). Save without the field → saves.
3. Retry of A's save under the same key after B... (B refused) — retry of a finished save after a newer save → receipt with `draft_superseded`.
4. Chemical with blank, 0, -1, "NaN" rate alongside valid lines → refused naming it; nothing written.
5. 0.4 ac × 0.0001 oz/ac → refused; 0.4 ac × 0.001 oz/ac → saves with total_applied 0.0004.
6. 400 g applied on a dry product sold in lb → GL/LB ≈ 0.8818 LB (not blank); oz/lb lines unchanged.
7. Three-payer split where per-payer rounding over-bills → payer quantities sum to ROUND(field total, 4); single payer identical to before.
8. Manual $1.00/oz price, product's sold unit changed to gal, old tab sends unit oz → saved at $128.00/gal; oz → each refuses naming both units.
9. Denied: anon, inactive user, actor mismatch — unchanged.

## Business decisions (answered by Mason 2026-12-13)

- **Q1 (#2776) — answer: (a) catalog cost at each Save.** When a draft is saved again later, the cost for commission is: (a) the product's catalog cost at that Save — recommended; the same rule Mason set for grower-share lines (2026-11-16) and today's behavior for admins; or (b) the cost from when the line was first added, kept through later saves. Consequence: (a) a catalog cost change before posting moves the draft's cost; (b) needs the old cost carried across rebuilds.
- **Q2 (#3252) — answer: (b) convert the typed price.** When a product's sold unit changes after a manual price was typed on an open draft: (a) stop and ask for the price again per the new unit — recommended; or (b) convert the typed price automatically (e.g. $1/oz → $128/gal); or (c) drop the manual price and use the quote/tier price.

## Cold challenge (Astra gpt-6.3-astra high, 2026-12-13): 128 findings, settled

Changed in the contract and build:
- **Mixed-version load (1):** the screen reads the field-row ids before the invoice row and lines, and refuses the load if the group changed between reads. A Save landing mid-load can only make the page's version older, so its next Save is refused, never applied over newer work.
- **Rate stored rounded (51, 52):** a rate with more than 4 decimal places is refused on every line (was gram/milligram lines only), screen and server, so reopening and saving cannot change a charge. Same rule Mason set 2026-12-06.
- **Bad rate text (43, 44, 54):** parsed in a guarded block; NaN and Infinity refused; an unnamed line is called "the unnamed chemical".
- **Metric cost check depended on the request (34, 35):** the catalog-cost zero-cents check now runs on every product line.
- **Follow-up after a lost reply (15-17, 24):** sends the earlier receipt's `saved_location_ids` under a new key and fingerprint; the local version advances from every receipt before Applied Info and billing run.
- **#3252 conversion rules (85, 89, 95):** units are "different" when their trimmed lower-case spellings differ; the factor is the writer's own converter; the price rounds to the nearest cent; units that do not convert, or a positive price that converts to 0 cents, refuse with `FIELD_APP_PRICE_UNIT_CHANGED`; a blank stored unit keeps today's reading. The screen shows the converted price on load and says which lines changed.
- **#3253 pool and ties (68, 71-73, 78, 79):** the pool is every payer the shares derive (a payer whose deleted member is skipped still takes its allocation, so it is not billed elsewhere); computed per chemical line, independent of loop order. A payer whose exact share is positive but whose allocation is 0 is refused with the existing too-small message. Before, that refusal hit a payer under 0.00005 sold units; now a payer under 0.0001 sold units that does not receive a leftover is refused too (it used to be billed 0.0001, more than it took).

Answered by evidence:
- **Below-cost wall (40):** for product lines the wall reads `products.current_cost` itself under `FOR SHARE` (`20270416180000` lines ~1060-1085), not the line's `cost_cents`, so the cost change does not change who is blocked.
- **Rep erases an admin custom-line cost (36):** already today: for reps `_cost_step2_field_app_chemicals` sets a no-product line's cost to 0 (live body, 2026-12-13).
- **Product swap keeps a manual price (90):** `selectProduct` sets `manual_override: false` (`FieldAppChemicalEntry.tsx`).
- **Post version instead of field-row ids (11, 122):** the post version hashes the whole invoice row, which the Applied Info and billing writes after every Save change, and reps read it only for their own invoices (`invoice_postable_version`); the field-row ids change only when Save rebuilds, which is what #2906 protects.
- **Zero live rows (104):** read-only query on production 2026-12-13: 0 `field_application` invoices of any status.
- **Rollback (107-110):** the recovery migration restores both bodies; the new screen then gets no `saved_location_ids`, asks for one reload after a Save, and still saves. No stored-data rewrite is needed: every draft is rebuilt by its next Save.

Out of scope, named as follow-ups (pre-existing, not changed by this batch): the separate Applied Info and billing writes after Save have no version of their own (2-4, 25); grower-share "included" lines and generated rows on reload (46-49); quote prices issued per an old unit (93); a custom line's price when its unit is changed (94); payer defaults changing in Field Setup between load and Save (8-10); when old app tabs stop being accepted without a version (5, 114).

Declined suggestions: one combined Save transaction (123) and versioning every stage (124) widen the change beyond the seven issues; splitting into several migrations (128) adds review cycles for no safety gain since all seven touch the same function.
