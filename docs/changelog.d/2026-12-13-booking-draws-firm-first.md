## 2026-12-13 — Orders reduce Firm stock reservations first (#3503)

A 4-gallon order against 10 Firm leaves 6 gallons set aside even when a Maybe or Just quoting pass sets the price. Duplicating a pass as Just quoting keeps the original hold and expiry unchanged. Migration `20270429060000_booking_draws_firm_first` changes the remaining-quantity calculation only. It leaves existing holds in place until the next normal refresh. Release requires review of the target differences. Job allowances (#3546) and Purchasing (#3577) are tested alongside it.

A job on a Just quoting pass now uses any available Firm or Maybe amount for the same product (#3546). Only the actual job needs stock above that amount. The job still uses the same quoted-price balance as pickup. A quote for 100 with 40 scheduled leaves 60 for pickup at the quoted price. Cancelling the job restores its share. The invoice price stays the same.
