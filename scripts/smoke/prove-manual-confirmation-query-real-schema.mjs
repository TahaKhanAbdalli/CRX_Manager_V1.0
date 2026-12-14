// Runs the actual confirmation read against synthetic data and the current schema in isolated containers.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { NAME, USERS, buildContainer, docker, id, psql, removeContainer, scalar, seedUsers } from './undo-paths/harness.mjs';

const apiName = `${NAME}-receipt-api`;
const secret = 'synthetic-only-receipt-proof-key-123456789';
const farm = id(8710), product = id(8711), order = id(8712), orderLine = id(8713), delivery = id(8714), line = id(8715);
const fullDelivery = id(8716), fullLine = id(8717), remainder = id(8718);
let apiStarted = false;
const jwt = (user) => {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ role: 'authenticated', sub: user })}`;
  return `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
};
try {
  buildContainer();
  seedUsers();
  psql(`BEGIN; SET LOCAL session_replication_role = replica;
    INSERT INTO public.customers (id,farm_name) VALUES ('${farm}','Synthetic confirmation');
    INSERT INTO public.products (id,product_name,product_form,inventory_unit) VALUES ('${product}','Synthetic product','liquid','Gal');
    INSERT INTO public.orders (id,order_number,customer_id,order_date,status,booking_draw,salesman_id) VALUES ('${order}','SYN-RECEIPT-ORDER','${farm}',CURRENT_DATE,'confirmed',false,'${USERS.rep}');
    INSERT INTO public.order_items (id,order_id,product_id,product_name,price_per_unit,total_units_needed,total_price) VALUES ('${orderLine}','${order}','${product}','Synthetic product',2,4,8);
    INSERT INTO public.deliveries (id,delivery_number,order_id,customer_id,created_by,status,completed_at,updated_at) VALUES ('${delivery}','SYN-RECEIPT','${order}','${farm}','${USERS.admin}','completed',now(),now());
    INSERT INTO public.delivery_items (id,delivery_id,order_item_id,product_id,quantity,quantity_delivered) VALUES ('${line}','${delivery}','${orderLine}','${product}',4,2);
    INSERT INTO public.deliveries (id,delivery_number,order_id,customer_id,created_by,status,completed_at,updated_at) VALUES ('${fullDelivery}','SYN-RECEIPT-FULL','${order}','${farm}','${USERS.admin}','completed',now(),now());
    INSERT INTO public.delivery_items (id,delivery_id,order_item_id,product_id,quantity,quantity_delivered) VALUES ('${fullLine}','${fullDelivery}','${orderLine}','${product}',4,4);
    INSERT INTO public.delivery_remainders (id,original_delivery_id,order_id,order_item_id,customer_id,product_id,quantity_remaining,status)
      VALUES ('${remainder}','${delivery}','${order}','${orderLine}','${farm}','${product}',2,'pending');
    COMMIT;`);
  psql(`SELECT public._enqueue_delivery_receipt('${delivery}', '${USERS.admin}'); SELECT public._enqueue_delivery_receipt('${fullDelivery}', '${USERS.admin}');`);
  const frozenPartial = scalar(`SELECT receipt->>'is_partial' FROM public.delivery_receipt_queue WHERE delivery_id='${delivery}'`);
  const frozenFull = scalar(`SELECT receipt->>'is_partial' FROM public.delivery_receipt_queue WHERE delivery_id='${fullDelivery}'`);
  assert.equal(frozenPartial, 'true');
  assert.equal(frozenFull, 'false');
  docker(['run', '-d', '--name', apiName, '--network', `container:${NAME}`,
    '-e', 'PGRST_DB_URI=postgres://postgres:postgres@127.0.0.1:5432/postgres',
    '-e', 'PGRST_DB_SCHEMAS=public', '-e', 'PGRST_DB_ANON_ROLE=anon', '-e', `PGRST_JWT_SECRET=${secret}`,
    'public.ecr.aws/supabase/postgrest:v14.16']);
  apiStarted = true;
  const query = 'id, quantity, quantity_delivered, product:products(product_name), delivery:deliveries!inner(id, status, completed_at, updated_at, customer_id, delivery_number, signed_by, completion_evidence)';
  const readTrip = (user, deliveryId) => {
    let response = '';
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const result = docker(['exec', NAME, 'curl', '-sS', '-i', '--get', '-H', `Authorization: Bearer ${jwt(user)}`,
        '-H', 'Prefer: count=exact', '--data-urlencode', `select=${query}`, '--data-urlencode', `delivery_id=eq.${deliveryId}`,
        'http://127.0.0.1:3000/delivery_items'], { allowFailure: true });
      if (result.status === 0 && result.stdout.includes('HTTP/1.1 200')) { response = result.stdout; break; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
    assert.match(response, /content-range:\s*0-0\/1/i, 'the exact count is returned');
    const body = JSON.parse(response.slice(response.indexOf('\r\n\r\n') + 4));
    assert.equal(body.length, 1);
    return body;
  };
  for (const user of [USERS.admin, USERS.rep]) {
    for (const scenario of [{ id: delivery, qty: 2, frozen: frozenPartial }, { id: fullDelivery, qty: 4, frozen: frozenFull }]) {
    const body = readTrip(user, scenario.id);
    assert.equal(body[0].delivery.id, scenario.id);
    assert.equal(body[0].delivery.status, 'completed');
    assert.equal(body[0].product.product_name, 'Synthetic product');
    assert.equal(body[0].quantity, 4);
    assert.equal(body[0].quantity_delivered, scenario.qty);
    assert.equal(String(body.some((item) => item.quantity_delivered < item.quantity)), scenario.frozen, 'fresh lines agree with the frozen completion receipt');
    }
  }
  for (const status of ['fulfilled', 'cancelled']) {
    psql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.delivery_remainders SET status='${status}' WHERE id='${remainder}'; COMMIT;`);
    for (const user of [USERS.admin, USERS.rep]) {
      const body = readTrip(user, delivery);
      assert.equal(String(body.some((item) => item.quantity_delivered < item.quantity)), frozenPartial, `${status} balance preserves the fresh trip answer`);
    }
    assert.equal(scalar(`SELECT receipt->>'is_partial' FROM public.delivery_receipt_queue WHERE delivery_id='${delivery}'`), frozenPartial);
  }
  console.log('MANUAL_CONFIRMATION_POSTGREST_QUERY_PROOF_PASS');
} finally {
  if (apiStarted) docker(['rm', '-f', apiName], { allowFailure: true });
  removeContainer();
}
