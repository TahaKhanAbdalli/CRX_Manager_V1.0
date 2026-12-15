**LOCAL CANDIDATE — NOT APPLIED.** `20270429011900_job_actor_mismatch.sql` (SQL sha256: `cf85c382c515514fd01894e1c9fa483daca32632893582f27be9ed440f090e10`) gives Start and Complete the standard `ACTOR_MISMATCH` prefix while retaining the existing wording for queued work.

Apply in one transaction after 20270428150000. The checks before and after replacement pin both public bodies, owner, security mode, search path and execute grants. The strict actor comparisons, private routines, replay keys and stored records stay unchanged.

If recovery is needed, restore the pinned public Start body from 20261123110000 and Complete body from 20270428150000 in a reviewed forward migration. Verify the current hashes first. Run the `field_job_authority` rollback chain against a migrated test database.
