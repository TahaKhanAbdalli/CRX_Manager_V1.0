## 2026-12-18: v0.5.0 accepted known issue item 8, offline staging key conflict (Mason)

Mason (Slack DM, 2026-12-18 21:25 Dubai): "Accept as known issues everything that's low impact, or that can't put a wrong money, stock, quantity or acreage figure into the database: timing cases, who-can-see-what edge cases, rare replays ...".

Batch apply review round 11 (on `994be292e`) found that `stage_offline_action` still tells a field user whether another person's receipt already holds an action ID or retry key. Both are unique across all users. Round 24 made every such conflict return the same generic `OFFLINE_STAGE_CONFLICT`. Removing the remaining signal would mean redesigning the receipt keys per user.

It reveals only that an ID or key is taken, never a receipt's contents, and it changes no figure. It is the same kind as accepted item 6, so it is added to both apply-review charters as item 8. #4149's broader items 8 to 11 were closed after Sol showed they could hide figures; this item is the narrow staging case only. The list is emptied when v0.5.0 ships.
