## 2026-12-16 — PR #4123 (quoting release): $/acre follows the rate, the total follows the quantity sold, and Q-2026-0007 may change

**Decision (Mason, 2026-12-16):** "price per acre for the line item needs to figure based of the entered rate per acre in box adn the unit price ... i want total price needs to come on the total product being sold , but the little $/Acre should stay same whether i have 7.5g or 5.46g on product totals". On the quote he had already sent: "i ahve a copy of that quote i made downlaoded so do wahtever you need and i can adjust from there". (Slack DM to Taha, 16 Dec, 4:19 to 4:20 PM Central.)

**Why:** the release refuses to go live while a sent quote has a line with a rate or acres, because a new download could print another $/acre under the same number. Live's only quote, Q-2026-0007, was sent once and then revised. A read of live at 4:15 PM Central showed a section's $/acre on that 1-acre quote moving by up to $1.09, with its total unchanged.

**What this forbids/implies:**
- $/acre is always price × rate, whatever quantity is sold. The line total is always price × the quantity sold. The two need not multiply out: 100 acres at 7 fl oz needs 5.47 gal, and with 7.5 gal typed the $/acre stays price × 7/128 while the total is price × 7.5.
- `20270427160300` lets Q-2026-0007 through only as it stood: revised, sent at 2026-12-16 20:33:42.100102 UTC, with exactly one version. If it is sent again, the apply refuses. No other sent quote is let through.
