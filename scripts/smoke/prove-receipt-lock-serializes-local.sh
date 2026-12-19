#!/usr/bin/env bash
# LOCAL DISPOSABLE DATABASE ONLY (never live). Two-session proof for 20270429090000 H2: while session A holds an
# uncommitted edit of a customer's prepay credit reference, session B's payment save for that customer waits on the
# per-customer receipt (advisory) lock instead of reading stale matches. Before the migration B does not wait.
# Usage: prove-receipt-lock-serializes-local.sh <docker container> [SQL files applied, uncommitted, in session A first...]
# Commits only an invented customer and prepay credit, and deletes them on exit.
set -uo pipefail
C="$1"; shift
PRE=""; for f in "$@"; do PRE+="$(cat "$f")"$'\n'; done
q() { docker exec -i "$C" psql -U postgres -tA -q "$@"; }
ADMIN=$(q -c "SELECT id FROM public.profiles WHERE role = 'admin' AND is_active ORDER BY created_at, id LIMIT 1;")
CUST=$(q -c "INSERT INTO public.customers (farm_name, is_active) VALUES ('Invented Lock Farm ' || gen_random_uuid(), true) RETURNING id;" | head -1)
q -c "SET session_replication_role = replica; INSERT INTO public.prepay_credits (customer_id, original_amount_cents, balance_cents, payment_method, reference_number, source_type, source_reference, created_by) VALUES ('$CUST', 500, 500, 'check', 'LOCK-1', 'check', 'LOCK-1', '$ADMIN');" >/dev/null
cleanup() { q -c "SET session_replication_role = replica; DELETE FROM public.prepay_credits WHERE customer_id = '$CUST'; DELETE FROM public.allocation_sets WHERE customer_id = '$CUST'; DELETE FROM public.customers WHERE id = '$CUST';" >/dev/null 2>&1; }
trap cleanup EXIT
BOUT=$(mktemp)
wait_s() { local end=$(( $(date +%s) + $1 )); while [ "$(date +%s)" -lt "$end" ]; do :; done; }

# Session A: (migration, uncommitted) then edit the reference; hold for 6 seconds; roll back.
{ echo "BEGIN;"; printf '%s' "$PRE"; echo "UPDATE public.prepay_credits SET reference_number = 'LOCK-2' WHERE customer_id = '$CUST'; SELECT pg_sleep(6); ROLLBACK;"; } \
  | docker exec -i "$C" psql -U postgres -q >/dev/null 2>&1 &
A=$!
wait_s 2
# Session B: a payment for the same customer, waiting at most 3 seconds for any lock.
{ cat <<SQL
BEGIN;
SET LOCAL lock_timeout = '3s';
SELECT set_config('request.jwt.claim.sub', '$ADMIN', true);
SELECT set_config('request.jwt.claims', '{"sub":"$ADMIN","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
SELECT 'B saved ' || (public.allocate_payment('$CUST', 700, 'ach', 'LOCK-B', p_idempotency_key => gen_random_uuid()::text)->>'success');
ROLLBACK;
SQL
} | docker exec -i "$C" psql -U postgres -q -tA > "$BOUT" 2>&1 &
B=$!
wait_s 1
WAITING=$(q -c "SELECT string_agg(DISTINCT locktype, ',') FROM pg_locks WHERE NOT granted AND locktype IN ('advisory', 'relation', 'transactionid', 'tuple');")
wait $B; wait $A
OUT=$(cat "$BOUT"); rm -f "$BOUT"
echo "B: $(echo "$OUT" | grep -E 'saved|ERROR' | head -1)"; echo "waiting lock types while B ran: ${WAITING:-none}"
if [ "$WAITING" = "advisory" ] && echo "$OUT" | grep -q 'lock timeout'; then
  echo "PASS: the payment save waited on the customer's receipt lock held by the uncommitted edit"; exit 0
fi
echo "FAIL: the payment save did not wait on the receipt lock"; exit 1
