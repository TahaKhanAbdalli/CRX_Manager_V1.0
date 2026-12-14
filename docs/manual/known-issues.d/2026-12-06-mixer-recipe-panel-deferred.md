## 2026-12-06 — Mixer tablet recipe panel: shared tank hidden by billing (mr-d)

**Severity:** MED. **Area:** Field app mixer tablet (`/mixer`, still switched off). **Status:** OPEN. **Owner:** field app orchestrator (builds). **Tracked:** the mixer recipe PR #3202 (mr-a, b, c, e, f, g and h fixed 2026-12-10).

- **Shared tank hidden by billing (mr-d, Sol r3).** Once field billing is on, billing one job on a shared tank can hide that tank from the still-open job, so the tablet proposes that job's original plan even if the last tank used a substitute. This depends on the field billing workflow, which is not built yet. Next: decide with that workflow how a partly billed shared tank shows on the tablet.

Found by Sol on 2026-12-10 (all already in the code before the mr-a to mr-h fixes; none changes stock on its own):

- **Mixer-denied applicator still reads jobs (mr-i).** The route honors a per-user Mixer denial, but the job-list database function checks the role and the Jobs denial only. Next: decide whether the database should check the Mixer denial too (permission change, Mason's call).
- **Carry-in hint uses the cached list (mr-j).** If the sprayer records a carried leftover after the list loads, the "carried in" warning can be missing although Confirm counts it. Next: read the rig's carry-over again when the tank form opens.
- **Confirm recheck hides a closed job (mr-k).** The plan recheck at Confirm turns the first failure into "could not read", so on a shared tank an earlier timeout can hide another job's closure until the database refuses the confirm. Nothing is saved. Next: read every job's answer there too, as the tank start now does.
- **Lost reply on a correction or leftover save (mr-l).** If the save commits and its reply is lost, the tablet can say it was not saved. A retry with the same key is safe. Next: check the load again after a failed save before saying so.

_Logged 2026-12-10 by PR #3481 (known-issues orchestrator)._
