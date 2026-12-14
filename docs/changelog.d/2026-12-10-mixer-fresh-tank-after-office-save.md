## 2026-12-10 — Mixer: an office save since the last tank starts the next tank fresh from the plan (#3331)

Mason, 2026-12-10, option A. The mixer's next tank used to copy the last tank and then patch in whatever the office
had changed (rate, warehouse, replaced lines). Each review round found a new gap in that patching (Sol r4 on #3331
HIGH 4 and 5). Now:

- If the office saved the job's products after the last tank, the next tank starts fresh from the current plan, like
  a first tank, and the tablet says so. The crew picks again any product it swapped and checks each warehouse.
- Otherwise the next tank repeats the last tank exactly: its warehouses, substitutes and off-plan products.
- A line the last tank named that is gone always starts fresh, so a stale line id is never sent.
- If the plan cannot be read, the last tank is followed as before.

Migration `20270422230000_job_lines_saved_at.sql`:
- adds `job_chemicals.saved_at` (existing rows get the migration time; new rows and edits get `clock_timestamp()`, the moment the row is written; save_job re-inserts a job's lines on every save);
- adds a trigger that bumps it when a planned field changes in place;
- returns it from `get_mixable_job_recipe` (dropped and created again with the same checks, grants and comment).

It gets the same column read grants as the table's other plain columns. There is no price, cost or stock change. After the migration applies, every
job's next tank starts from the plan once, because existing lines take the migration's time.

Proof: unit tests (`mixerLoadDraft.test.ts`; 5 new cases fail on the old code) and the mixer browser walkthrough
(fresh tank after an office save, repeat keeping the crew's warehouse, a replaced line, a removed product, an
emptied plan). Not verified: the staging `Database` run, which happens after merge.
