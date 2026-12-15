## 2026-12-13 — Just quoting and partial orders (#3577)

Mason confirmed that an order for 4 against a booking with 10 Firm and 10 Just quoting of the same product leaves 6 Firm, even when the price came from the Just quoting pass. A price-only pass must not restore demand. Buying still counts the real open order. Purchasing keeps its November 19 conservative estimate among eligible passes (Maybe before Firm) and checks excess draws against the full quote. A job takes its own Firm or Maybe quantity first. A price-only pass cannot absorb shared demand.

Mason requested one PR covering the Purchasing read, inventory and field jobs. Mason's team owns all field application work. On December 13 Mason asked us to proceed with Firm-first holds and partial order attribution in #3503 together with job draw limits and billing in #3546. Required PR reviews remain separate from ownership. This change does not reconcile existing holds.

## Scheduled jobs and the pickup price (#3546)

Mason confirmed the limit for 100 gallons quoted with 40 scheduled for spraying. Require a new price decision above 60 more gallons for pickup. Cancelling the job frees its 40 and completing it keeps those 40 used. The job invoice uses its agreed price. Job and order quantities share a single quoted-price balance by product. Only the Firm and Maybe portion reduces booking demand. A 15-gallon job using 10 Firm and 15 Just quoting keeps 15 for the job, leaves no separate Firm hold and leaves 10 at the quoted price for pickup. Keep any change to older bookings on hold until Mason has reviewed and approved the private list.
