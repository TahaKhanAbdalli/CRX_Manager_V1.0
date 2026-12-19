**LOCAL CANDIDATE — NOT APPLIED.** `20270428140000_keep_job_version_on_print.sql` (SQL sha256: `02ac0ff98b2badf4fad77834f95be7bb762ce065b25fa089c93d8ba093c62676`) keeps the current job version when only the print time or printer changes. Job saves and dispatch changes still invalidate older forms (#3545).

The existing trigger stays private. No row, policy, public function signature or stock calculation changes. To restore the previous behavior, reissue the original trigger function from 20270424030000 in a reviewed forward migration. This would make a print invalidate open forms again.

Requires the version trigger from 20270424030000. The current later triggers either run on other columns or maintain completed_at from the existing job status. Recheck that assumption with any new BEFORE UPDATE trigger. Each application print has its own transaction. Two identical writes in one transaction conservatively count the second as a job touch.
