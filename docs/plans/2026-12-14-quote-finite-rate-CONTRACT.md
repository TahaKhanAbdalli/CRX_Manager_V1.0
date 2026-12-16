# Quote rates on typed quantities

At 409ceb67c5, the rule from #3943 is to use the application rate for both per-acre figures. The requested correction treats non-finite rates like missing rates.

- Keep save_quote permissions, retries, totals and its numeric rate cast. QuoteBuilder sends null for non-finite rates, including values read back as text. Keep valid rates unchanged.
- Replace only the private trigger function from 20270428170000. For units_direct, return the cleared per-acre fields for missing, non-positive, NaN or infinite rates. Leave the raw database rate, unit checks, rate_acres calculations and existing rows alone. No new access or RPC.
- The database protects existing callers independently of the screen. Apply after #3943 in one transaction. To reverse, restore only the previous function definition after checking the installed hash.
- In a local rollback smoke, save separate drafts through save_quote and read quote_items. Expect both per-acre fields null for invalid rates. At $16/Gal and 8 fl oz, buying 50 gal for 1 acre or rounding 47.9 gal up to 50 for 766.4 acres gives 8 oz and $1 per acre, $800 total. Check the outgoing draft payload in QuoteBuilder tests. No remote database checks.
