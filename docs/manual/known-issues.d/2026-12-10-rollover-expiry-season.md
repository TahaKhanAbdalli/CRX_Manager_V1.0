## 2026-12-10 — A quote rolled over to a later season expires at the end of the current season

**Severity:** MED. **Area:** Quotes / bookings (rollover, send, booked prices, stock holds). **Status:** OPEN; rule decided (Mason, 2026-12-10, on #3409), fix not built yet. **Owner:** Taha (quoting lane). **Tracked:** #3409 (Test 1 finding).

A quote rolled over to a later season (for example, Roll over to season 2028 in December 2026) shows "valid until 9/30/2027", and the database stores that date when the quote is sent. The send step (`_create_quote_version_owner_impl`, migration `20261029100000_booking_season_end_expiry`) sets the expiry to the rep's picked date, else `season_end_date(compute_season(today))`: the end of the season the send happens in, not the quote's own season.

The quote page and its downloaded PDF work the date out from today's season too, so they match the stored date only until the season boundary. After that they show the end of whatever season today is in (9/30/2028 from October 2027, 9/30/2029 from October 2028) while the database (and the copy emailed to the grower) still says 9/30/2027.

Price effect: `expires_at` is the booked-price hold date. A blend-ticket or field-application invoice uses the quote's booked price only while `expires_at` is on or after the application date (the ticket's date, else the job's date; `20270125163000_ki81_invoices_bill_sent_quote_price`, current body `20270409200000`). So for a 2028 booking sent with the default date, an application dated Oct 1, 2027 or later (the whole of season 2028) bills at list price instead. A delivery invoice bills its order line's price and is not affected this way.

Stock effect: when the stored date passes, the booking-expiry job (`20270308130000`) can expire an undrawn, non-planned Firm booking with no linked job and release its stock holds before the target season's need dates.

Decided rule (Mason, 2026-12-10): a quote expires at the end of its own season (a quote rolled over to 2028 holds its booked prices through 9/30/2028) unless the rep picks a date. Planned after Dec 15; it changes the database send step, so it needs a migration, and the screen and the PDF change with it.

**Workaround:** on a quote rolled over to a later season, the rep picks the expiry date ("Pick a date", for example the target season's Sept 30), saves the quote, then sends it.
