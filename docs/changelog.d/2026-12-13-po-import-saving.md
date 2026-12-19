## 2026-12-13 - Keep confirmed supplier import batches consistent

The importer keeps the confirmed batch read-only while saving. After a partial failure, successful orders stay locked and staff can retry the remaining documents. The order list refreshes after successful saves. Closing after a lost reply searches the list by vendor reference. If no match appears, ask an admin to check before importing again.
