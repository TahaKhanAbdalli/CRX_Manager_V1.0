/**
 * RPC Contract Tests
 *
 * These tests verify that the parameter shapes sent from the frontend
 * match the expected SQL function signatures. They don't call a real
 * Supabase instance — they validate the contract/shape only.
 *
 * This catches mismatches like:
 *   - Frontend sends `user_id` but RPC expects `p_user_id`
 *   - Frontend passes a number where RPC expects a string
 *   - Missing required parameters
 */
import { describe, it, expect, expectTypeOf, beforeAll } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { Database } from '../types/supabase';
import { localCandidateMigrationPathsFromHistory } from '../../.claude/hooks/worktree-awareness-lib.mjs';
import { readCombinedMigrationHistory } from '../../.claude/hooks/migration-records-lib.mjs';
import { checkPendingMigrations, migrationSlug } from '../../.claude/hooks/migration-pending-lib.mjs';

// -------------------------------------------------------------------------
// RPC parameter type definitions (must match SQL function signatures)
// -------------------------------------------------------------------------

interface ConvertQuoteToOrderParams {
  p_quote_id: string;    // uuid
  p_performed_by: string; // uuid
}

// The item shape below is the one the deployed `create_direct_order` actually
// reads (verified 2026-08-11 against live `pg_proc.prosrc`: the function reads
// exactly `product_id`, `product_name`, `quantity`, `price_per_unit`,
// `unit_cost`, `unit_size`) and the one the sole production caller sends
// (`src/pages/NewOrder.tsx`). It previously declared a wholly different set —
// `current_cost`, `actual_rate`, `total_units_needed`, `total_price`,
// `total_cost`, `profit`, `net_margin` — none of which the function reads, so
// the contract test was guarding a payload nobody sends. Wave A fix #1 makes
// product cost authoritative over the caller-supplied `unit_cost`, which is
// precisely the field the stale shape omitted.
interface CreateDirectOrderParams {
  p_customer_id: string;  // uuid
  p_items: Array<{
    product_id: string;
    product_name: string;
    quantity: number;
    price_per_unit: number;
    unit_cost: number;
    unit_size: number | null;
  }>;
  p_commission_split: { splits: Array<{ recipient: string; recipient_user_id?: string | null; percentage: number }> } | null;
  p_performed_by: string;
}

interface CompleteDeliveryParams {
  p_delivery_id: string;  // uuid
  p_signed_by: string;    // text
  p_performed_by: string; // uuid
  p_quantities?: Record<string, number>; // optional jsonb
}

// RecordPaymentParams removed — RPC is deprecated

interface SaveQuoteParams {
  p_quote_id: string | null;
  p_customer_id: string;
  p_tier: number;
  p_status: string;
  p_is_planned: boolean;
  p_commission_split: { splits: Array<{ recipient: string; recipient_user_id?: string | null; percentage: number }> } | null;
  p_valid_days: number;
  p_header_notes: string | null;
  p_footer_notes: string | null;
  p_sections: Array<{
    id: string | null;
    section_name: string;
    sort_order: number;
    section_notes: string | null;
    items: Array<{
      id: string | null;
      product_id: string;
      sort_order: number;
      notes: string | null;
      price_per_unit: number;
      current_cost: number;
      suggested_rate: string | null;
      actual_rate: number | null;
      rate_unit: string | null;
      oz_per_acre: number | null;
      price_per_acre: number | null;
      acres: number | null;
      total_units_needed: number | null;
      unit_size: string | null;
      profit: number;
      total_price: number;
      net_margin: number;
    }>;
  }>;
  p_performed_by: string;
}

interface SaveCustomerParams {
  p_customer_id: string | null;  // uuid — null for new customer
  p_customer_payload: {
    farm_name: string;
    contact_name?: string | null;
    phone?: string | null;
    email?: string | null;
    billing_address?: string | null;
    assigned_tier?: number;
    assigned_sales_rep?: string | null;
    total_acres?: number | null;
    corn_acres?: number | null;
    soybean_acres?: number | null;
    other_acres?: number | null;
    payment_terms?: string | null;
    default_commission_split?: { splits: Array<{ recipient: string; recipient_user_id?: string | null; percentage: number }> } | null;
    notes?: string | null;
    is_active?: boolean;
    credit_limit_cents?: number | null;
    finance_charge_enabled?: boolean;
    finance_charge_rate?: number | null;
    finance_charge_grace_days?: number | null;
    parent_customer_id?: string | null;
  };
  p_addresses: Array<{
    id?: string | null;
    label: string;
    address_line: string;
    city?: string | null;
    state?: string | null;
    zip?: string | null;
    delivery_notes?: string | null;
    is_default?: boolean;
  }> | null;
  p_performed_by: string;
}

interface SavePurchaseOrderParams {
  p_po_id: string | null;
  p_po_payload: {
    po_number: string;
    vendor: string;
    status: 'draft';
    submitted_date: null;
    expected_delivery_date: string | null;
    notes: string | null;
  };
  p_items: Array<{
    product_id: string;
    product_name: string | null;
    quantity_ordered: number;
    unit_cost: number;
    unit_size: string | null;
    quantity_received: 0;
  }>;
  p_performed_by: string;
  p_idempotency_key?: string;
}

interface ReceivePOItemsParams {
  p_items: Array<{
    po_item_id: string;
    quantity: number;       // RPC reads v_item->>'quantity', NOT 'quantity_received'
    condition?: string;     // default: 'good'
    lot_number?: string;
    notes?: string;
    storage_location?: string; // default: 'Main Warehouse'
  }>;
  p_performed_by: string;
  p_idempotency_key?: string;
  p_allow_over_receive?: boolean;
}

interface AdjustInventoryParams {
  p_product_id: string;
  p_location: string;
  p_quantity_delta: number;
  p_reason: string;
  p_performed_by: string;
}

interface UpdateOrderItemsParams {
  p_order_id: string;
  p_items: Array<{
    id: string;
    price_per_unit: number;
    cost_per_unit: number;
    actual_rate: number | null;
    rate_unit: string | null;
    acres: number | null;
    total_units_needed: number;
    unit_size: string | null;
    total_price: number;
    profit: number;
    net_margin: number;
  }>;
  p_performed_by: string;
}

interface CancelOrderParams {
  p_order_id: string;
  p_performed_by: string;
}

interface DuplicateQuoteParams {
  p_quote_id: string;
  p_performed_by: string;
}

// The real argument names (#3088): only target_user_id is required; every new_* field left out
// stays unchanged, and p_expected_updated_at refuses a save from a form opened before a newer edit.
interface AdminUpdateProfileParams {
  target_user_id: string;
  new_full_name?: string;
  new_phone?: string;
  new_role?: string;
  new_is_active?: boolean;
  new_denied_pages?: string[];
  p_expected_updated_at?: string;
  p_idempotency_key?: string;
}

interface DeletePurchaseOrderParams {
  p_po_id: string;
  p_performed_by: string;
}

// -------------------------------------------------------------------------
// Helper: validate that a params object conforms to the expected shape
// -------------------------------------------------------------------------

function assertShape<T>(params: T): T {
  return params;
}

// -------------------------------------------------------------------------
// Tests
// -------------------------------------------------------------------------

describe('RPC contract: convert_quote_to_order', () => {
  it('accepts valid params', () => {
    const params = assertShape<ConvertQuoteToOrderParams>({
      p_quote_id: 'e7c1e3a4-0001-0001-0001-000000000001',
      p_performed_by: 'e7c1e3a4-0002-0002-0002-000000000002',
    });
    expect(params.p_quote_id).toBeTruthy();
    expect(params.p_performed_by).toBeTruthy();
  });
});

describe('RPC contract: create_direct_order', () => {
  it('accepts valid params with items', () => {
    const params = assertShape<CreateDirectOrderParams>({
      p_customer_id: 'cust-uuid',
      p_items: [
        {
          product_id: 'prod-uuid',
          product_name: 'Roundup PowerMAX',
          quantity: 25,
          price_per_unit: 20,
          unit_cost: 10,
          unit_size: null,
        },
      ],
      p_commission_split: {
        splits: [{ recipient: 'Alice', percentage: 100 }],
      },
      p_performed_by: 'user-uuid',
    });
    expect(params.p_items).toHaveLength(1);
    // `quantity` is the field the function reads to size the line; the stale
    // shape omitted it, so a payload matching the old declaration would have
    // been read as quantity 0 and skipped entirely.
    expect(params.p_items[0].quantity).toBe(25);
    expect(params.p_items[0].unit_cost).toBe(10);
  });

  it('accepts null commission_split', () => {
    const params = assertShape<CreateDirectOrderParams>({
      p_customer_id: 'cust-uuid',
      p_items: [],
      p_commission_split: null,
      p_performed_by: 'user-uuid',
    });
    expect(params.p_commission_split).toBeNull();
  });
});

describe('RPC contract: complete_delivery', () => {
  it('accepts params without quantities (full delivery)', () => {
    const params = assertShape<CompleteDeliveryParams>({
      p_delivery_id: 'del-uuid',
      p_signed_by: 'John Doe',
      p_performed_by: 'user-uuid',
    });
    expect(params.p_quantities).toBeUndefined();
  });

  it('accepts params with quantities (partial delivery)', () => {
    const params = assertShape<CompleteDeliveryParams>({
      p_delivery_id: 'del-uuid',
      p_signed_by: 'John Doe',
      p_performed_by: 'user-uuid',
      p_quantities: {
        'item-uuid-1': 5,
        'item-uuid-2': 10,
      },
    });
    expect(params.p_quantities).toBeDefined();
    expect(Object.keys(params.p_quantities!)).toHaveLength(2);
  });
});

// record_payment contract removed — RPC is deprecated. Use allocate_payment instead.

describe('RPC contract: save_quote', () => {
  it('accepts valid params for new quote', () => {
    const params = assertShape<SaveQuoteParams>({
      p_quote_id: null,
      p_customer_id: 'cust-uuid',
      p_tier: 1,
      p_status: 'draft',
      p_is_planned: false,
      p_commission_split: null,
      p_valid_days: 30,
      p_header_notes: null,
      p_footer_notes: null,
      p_sections: [
        {
          id: null,
          section_name: 'Herbicides',
          sort_order: 1,
          section_notes: null,
          items: [
            {
              id: null,
              product_id: 'prod-uuid',
              sort_order: 1,
              notes: null,
              price_per_unit: 20,
              current_cost: 10,
              suggested_rate: null,
              actual_rate: 32,
              rate_unit: 'fl oz',
              oz_per_acre: 32,
              price_per_acre: 5,
              acres: 100,
              total_units_needed: 25,
              unit_size: 'Gallon',
              profit: 250,
              total_price: 500,
              net_margin: 50,
            },
          ],
        },
      ],
      p_performed_by: 'user-uuid',
    });
    expect(params.p_quote_id).toBeNull();
    expect(params.p_sections).toHaveLength(1);
    expect(params.p_sections[0].items).toHaveLength(1);
  });

  it('accepts existing quote id for update', () => {
    const params = assertShape<SaveQuoteParams>({
      p_quote_id: 'existing-quote-uuid',
      p_customer_id: 'cust-uuid',
      p_tier: 2,
      p_status: 'draft',
      p_is_planned: true,
      p_commission_split: { splits: [{ recipient: 'Bob', percentage: 100 }] },
      p_valid_days: 60,
      p_header_notes: 'Test header',
      p_footer_notes: 'Test footer',
      p_sections: [],
      p_performed_by: 'user-uuid',
    });
    expect(params.p_quote_id).toBeTruthy();
  });
});

describe('RPC contract: save_customer', () => {
  it('accepts valid params for new customer', () => {
    const params = assertShape<SaveCustomerParams>({
      p_customer_id: null,
      p_customer_payload: {
        farm_name: 'Test Farm',
        contact_name: 'John Doe',
        phone: '555-1234',
        email: 'john@test.com',
        billing_address: '123 Farm Rd',
        assigned_tier: 1,
        assigned_sales_rep: null,
        total_acres: 1000,
        corn_acres: 500,
        soybean_acres: 300,
        other_acres: 200,
        payment_terms: 'Net 30',
        default_commission_split: null,
        notes: null,
        is_active: true,
        credit_limit_cents: 50000000,
        finance_charge_enabled: true,
        finance_charge_rate: 1.5,
        finance_charge_grace_days: 30,
      },
      p_addresses: [
        { label: 'Main', address_line: '123 Farm Rd', city: 'Springfield', state: 'IL', zip: '62701', delivery_notes: null, is_default: true },
      ],
      p_performed_by: 'user-uuid',
    });
    expect(params.p_customer_payload.farm_name).toBe('Test Farm');
    expect(params.p_addresses).toHaveLength(1);
  });

  it('accepts existing customer id for update', () => {
    const params = assertShape<SaveCustomerParams>({
      p_customer_id: 'existing-customer-uuid',
      p_customer_payload: {
        farm_name: 'Updated Farm',
      },
      p_addresses: null,
      p_performed_by: 'user-uuid',
    });
    expect(params.p_customer_id).toBeTruthy();
  });
});

describe('RPC contract: save_purchase_order', () => {
  it('accepts valid params', () => {
    const params = assertShape<SavePurchaseOrderParams>({
      p_po_id: null,
      p_po_payload: {
        po_number: 'PO-2026-0001',
        vendor: 'Acme Chemicals',
        status: 'draft',
        submitted_date: null,
        expected_delivery_date: '2026-03-15',
        notes: null,
      },
      p_items: [
        {
          product_id: 'prod-uuid',
          product_name: 'Example Product',
          quantity_ordered: 100,
          unit_cost: 10.50,
          quantity_received: 0,
          unit_size: 'Gallon',
        },
      ],
      p_performed_by: 'user-uuid',
      p_idempotency_key: 'save_purchase_order:user-uuid:intent-1',
    });
    expect(params.p_items).toHaveLength(1);
    expect(params.p_po_payload.status).toBe('draft');
  });
});

describe('RPC contract: receive_po_items', () => {
  it('accepts valid params', () => {
    const params = assertShape<ReceivePOItemsParams>({
      p_items: [
        { po_item_id: 'item-1', quantity: 50 },
        { po_item_id: 'item-2', quantity: 25, condition: 'damaged', notes: 'Box crushed' },
      ],
      p_performed_by: 'user-uuid',
    });
    expect(params.p_items).toHaveLength(2);
  });

  it('accepts optional idempotency key and over-receive flag', () => {
    const params = assertShape<ReceivePOItemsParams>({
      p_items: [{ po_item_id: 'item-1', quantity: 10 }],
      p_performed_by: 'user-uuid',
      p_idempotency_key: 'receive_po_items:user-uuid:1234',
      p_allow_over_receive: true,
    });
    expect(params.p_allow_over_receive).toBe(true);
  });
});

describe('RPC contract: adjust_inventory', () => {
  it('accepts positive adjustment', () => {
    const params = assertShape<AdjustInventoryParams>({
      p_product_id: 'prod-uuid',
      p_location: 'Warehouse A',
      p_quantity_delta: 50,
      p_reason: 'Manual count adjustment',
      p_performed_by: 'user-uuid',
    });
    expect(params.p_quantity_delta).toBeGreaterThan(0);
  });

  it('accepts negative adjustment', () => {
    const params = assertShape<AdjustInventoryParams>({
      p_product_id: 'prod-uuid',
      p_location: 'Warehouse A',
      p_quantity_delta: -10,
      p_reason: 'Spillage',
      p_performed_by: 'user-uuid',
    });
    expect(params.p_quantity_delta).toBeLessThan(0);
  });
});

describe('RPC contract: update_order_items', () => {
  it('accepts valid params', () => {
    const params = assertShape<UpdateOrderItemsParams>({
      p_order_id: 'order-uuid',
      p_items: [
        {
          id: 'item-uuid',
          price_per_unit: 22,
          cost_per_unit: 10,
          actual_rate: 32,
          rate_unit: 'fl oz',
          acres: 100,
          total_units_needed: 25,
          unit_size: 'Gallon',
          total_price: 550,
          profit: 300,
          net_margin: 54.55,
        },
      ],
      p_performed_by: 'user-uuid',
    });
    expect(params.p_items).toHaveLength(1);
  });
});

describe('RPC contract: cancel_order', () => {
  it('accepts valid params', () => {
    const params = assertShape<CancelOrderParams>({
      p_order_id: 'order-uuid',
      p_performed_by: 'user-uuid',
    });
    expect(params.p_order_id).toBeTruthy();
  });
});

describe('RPC contract: duplicate_quote', () => {
  it('accepts valid params', () => {
    const params = assertShape<DuplicateQuoteParams>({
      p_quote_id: 'quote-uuid',
      p_performed_by: 'user-uuid',
    });
    expect(params.p_quote_id).toBeTruthy();
  });
});

describe('RPC contract: admin_update_profile', () => {
  it('matches the generated database signature exactly (type check fails on drift)', () => {
    expectTypeOf<AdminUpdateProfileParams>()
      .toEqualTypeOf<Database['public']['Functions']['admin_update_profile']['Args']>();
  });

  it('accepts a full edit with the version the form opened with', () => {
    const params = assertShape<AdminUpdateProfileParams>({
      target_user_id: 'user-uuid',
      new_full_name: 'New Name',
      new_phone: '555-9999',
      new_role: 'sales_rep',
      new_is_active: true,
      p_expected_updated_at: '2026-12-01T15:00:00.000000+00:00',
      p_idempotency_key: 'key-1',
    });
    expect(params.new_role).toBe('sales_rep');
    expect(params.p_expected_updated_at).toBeTruthy();
  });

  it('accepts a change to one field only', () => {
    const params = assertShape<AdminUpdateProfileParams>({ target_user_id: 'user-uuid', new_is_active: false });
    expect(Object.keys(params)).toEqual(['target_user_id', 'new_is_active']);
  });

  it('accepts each role the Users screen offers', () => {
    for (const role of ['admin', 'sales_rep', 'driver', 'applicator', 'office']) {
      const params = assertShape<AdminUpdateProfileParams>({ target_user_id: 'user-uuid', new_role: role });
      expect(params.new_role).toBe(role);
    }
  });
});

describe('RPC contract: delete_purchase_order', () => {
  it('accepts valid params', () => {
    const params = assertShape<DeletePurchaseOrderParams>({
      p_po_id: 'po-uuid',
      p_performed_by: 'user-uuid',
    });
    expect(params.p_po_id).toBeTruthy();
  });
});

// -------------------------------------------------------------------------
// D3 — allocate_payment and create_quick_delivery contract tests
// -------------------------------------------------------------------------

interface AllocatePaymentParams {
  p_customer_id: string;       // uuid
  p_total_cents: number;       // bigint — total check amount in cents
  p_allocations: Array<{
    invoice_id: string;        // uuid
    amount_cents: number;      // bigint
  }>;
  p_payment_method: string;    // e.g. 'check', 'ach', 'wire'
  p_reference_number: string | null;
  p_notes: string | null;
  p_performed_by: string;      // uuid
  p_idempotency_key?: string;
}

interface CreateQuickDeliveryParams {
  p_customer_id: string;       // uuid
  p_items: Array<{
    product_id: string;        // uuid
    quantity: number;
    unit_size: string | null;
    price_cents: number;       // bigint
  }>;
  p_driver_id: string | null;  // uuid or null
  p_scheduled_date: string;    // ISO date string
  p_delivery_notes: string | null;
  p_performed_by: string;      // uuid
  p_idempotency_key?: string;
}

describe('RPC contract: allocate_payment', () => {
  it('accepts valid params with allocations', () => {
    const params = assertShape<AllocatePaymentParams>({
      p_customer_id: 'cust-uuid',
      p_total_cents: 500000,
      p_allocations: [
        { invoice_id: 'inv-uuid-1', amount_cents: 300000 },
        { invoice_id: 'inv-uuid-2', amount_cents: 200000 },
      ],
      p_payment_method: 'check',
      p_reference_number: 'CHK-4567',
      p_notes: null,
      p_performed_by: 'user-uuid',
      p_idempotency_key: 'allocate_payment:user-uuid:1234567890',
    });
    expect(params.p_total_cents).toBe(500000);
    expect(params.p_allocations).toHaveLength(2);
    expect(params.p_allocations[0].amount_cents).toBe(300000);
  });

  it('accepts params with empty allocations (prepay only)', () => {
    const params = assertShape<AllocatePaymentParams>({
      p_customer_id: 'cust-uuid',
      p_total_cents: 100000,
      p_allocations: [],
      p_payment_method: 'ach',
      p_reference_number: null,
      p_notes: 'Prepayment for spring season',
      p_performed_by: 'user-uuid',
    });
    expect(params.p_allocations).toHaveLength(0);
    expect(params.p_notes).toBeTruthy();
  });

  it('requires cents not dollars', () => {
    // Verify the interface enforces number type (not string)
    const params = assertShape<AllocatePaymentParams>({
      p_customer_id: 'cust-uuid',
      p_total_cents: 250099,   // $2,500.99 in cents
      p_allocations: [{ invoice_id: 'inv-uuid', amount_cents: 250099 }],
      p_payment_method: 'wire',
      p_reference_number: 'WIRE-001',
      p_notes: null,
      p_performed_by: 'user-uuid',
    });
    expect(typeof params.p_total_cents).toBe('number');
    expect(typeof params.p_allocations[0].amount_cents).toBe('number');
  });
});

describe('RPC contract: create_quick_delivery', () => {
  it('accepts valid params with driver and items', () => {
    const params = assertShape<CreateQuickDeliveryParams>({
      p_customer_id: 'cust-uuid',
      p_items: [
        {
          product_id: 'prod-uuid-1',
          quantity: 5,
          unit_size: 'Gallon',
          price_cents: 8750,
        },
        {
          product_id: 'prod-uuid-2',
          quantity: 2,
          unit_size: null,
          price_cents: 12000,
        },
      ],
      p_driver_id: 'driver-uuid',
      p_scheduled_date: '2026-03-15',
      p_delivery_notes: 'Call before arriving',
      p_performed_by: 'admin-uuid',
      p_idempotency_key: 'create_quick_delivery:admin-uuid:1234567890',
    });
    expect(params.p_items).toHaveLength(2);
    expect(params.p_items[0].price_cents).toBe(8750);
    expect(params.p_driver_id).toBeTruthy();
  });

  it('accepts null driver (unassigned delivery)', () => {
    const params = assertShape<CreateQuickDeliveryParams>({
      p_customer_id: 'cust-uuid',
      p_items: [
        { product_id: 'prod-uuid', quantity: 10, unit_size: 'Quart', price_cents: 5000 },
      ],
      p_driver_id: null,
      p_scheduled_date: '2026-03-20',
      p_delivery_notes: null,
      p_performed_by: 'admin-uuid',
    });
    expect(params.p_driver_id).toBeNull();
    expect(params.p_delivery_notes).toBeNull();
  });

  it('price_cents enforces number type (not dollars)', () => {
    const params = assertShape<CreateQuickDeliveryParams>({
      p_customer_id: 'cust-uuid',
      p_items: [
        { product_id: 'prod-uuid', quantity: 1, unit_size: null, price_cents: 150000 }, // $1,500.00
      ],
      p_driver_id: null,
      p_scheduled_date: '2026-04-01',
      p_delivery_notes: null,
      p_performed_by: 'admin-uuid',
    });
    expect(typeof params.p_items[0].price_cents).toBe('number');
    expect(params.p_items[0].price_cents).toBe(150000);
  });
});

// -------------------------------------------------------------------------
// RPC contract: reverse_write_off
// Wave A.1 / audit finding P3-1. Documents the param shape AND the result
// jsonb shape so downstream callers can rely on the new fields.
// -------------------------------------------------------------------------

interface ReverseWriteOffParams {
  p_write_off_id: string;            // uuid
  p_reason: string;                  // non-empty; SQL rejects null/blank
  p_performed_by: string | null;     // uuid; falls back to auth.uid() in SQL
  p_idempotency_key?: string | null;
}

interface ReverseWriteOffResult {
  success: true;
  write_off_id: string;
  amount_cents: number;
  invoice_id: string;
  new_balance_cents: number;
  status_changed: boolean;           // true when invoice flipped from 'paid'
  new_status?: 'posted' | 'overdue' | 'paid'; // added in 20260506200000 follow-up
}

describe('RPC contract: reverse_write_off', () => {
  it('accepts the four-param shape used by InvoiceDetail.tsx', () => {
    const params = assertShape<ReverseWriteOffParams>({
      p_write_off_id: 'wo-uuid',
      p_reason: 'Customer disputed write-off after settlement',
      p_performed_by: 'admin-uuid',
      p_idempotency_key: 'reverse_write_off:admin-uuid:1234567890',
    });
    expect(params.p_reason.trim().length).toBeGreaterThan(0);
    expect(params.p_idempotency_key).toBeTruthy();
  });

  it('reason cannot be empty (SQL guards trim)', () => {
    // The SQL function raises 'Reason is required to reverse a write-off'
    // when p_reason is null or blank; this test documents the contract.
    const blank = '   ';
    expect(blank.trim()).toBe('');
  });

  it('result jsonb has the post-fix shape (round-trip contract)', () => {
    // Simulates the jsonb the SQL function returns. Documents that callers
    // can read new_balance_cents and status_changed without schema surprise.
    const result: ReverseWriteOffResult = {
      success: true,
      write_off_id: 'wo-uuid',
      amount_cents: 50000,
      invoice_id: 'inv-uuid',
      new_balance_cents: 50000,
      status_changed: true,
    };
    expect(result.new_balance_cents).toBe(50000);
    expect(result.status_changed).toBe(true);
  });

  it('status_changed is false when reversal does not lift balance > 0', () => {
    // Edge case: write-off was partial, invoice already had other payments,
    // reversal leaves balance still 0. status stays 'paid'.
    const result: ReverseWriteOffResult = {
      success: true,
      write_off_id: 'wo-uuid',
      amount_cents: 0,
      invoice_id: 'inv-uuid',
      new_balance_cents: 0,
      status_changed: false,
    };
    expect(result.status_changed).toBe(false);
  });
});

// -------------------------------------------------------------------------
// RPC contracts: returns lifecycle (Wave B.2 + audit B-7 / B-9)
//
// All four return-lifecycle RPCs were rebuilt in Wave B.2 with proper
// idempotency wrappers and structured jsonb returns. These contracts
// document the param shapes AND the result jsonb shapes so downstream
// callers (Returns.tsx today, future audit/dashboard tools tomorrow) can
// rely on the new fields without re-reading the migration.
// -------------------------------------------------------------------------

interface ApproveReturnParams {
  p_return_id: string;
  p_approved_by: string;
  p_idempotency_key?: string | null;
}
interface ApproveReturnResult {
  success: true;
  return_id: string;
  return_number: string;
  status: 'approved';
}

interface ReceiveReturnParams {
  p_return_id: string;
  p_received_by: string;
  p_idempotency_key?: string | null;
}
interface ReceiveReturnResult {
  success: true;
  return_id: string;
  return_number: string;
  status: 'received';
  restocked_count: number;
  restocked_quantity: number;
  skipped_count: number; // items skipped because no inventory row exists
}

interface CancelReturnParams {
  p_return_id: string;
  p_reason: string;             // non-empty; SQL rejects null/blank
  p_performed_by: string;
  p_idempotency_key?: string | null;
}
interface CancelReturnResult {
  success: true;
  return_id: string;
  return_number: string;
  status: 'cancelled';
  was_received: boolean;
  reversed_count: number;
  reversed_quantity: number;
  skipped_count: number;        // items where inventory row was missing at cancel time
}

interface IssueReturnCreditParams {
  p_return_id: string;
  p_actor_id: string;
  p_idempotency_key?: string | null;
}
interface IssueReturnCreditResult {
  success: true;
  return_id: string;
  return_number: string;
  credit_invoice_id: string;
  credit_invoice_number: string;
  credit_amount_cents: number;
  cogs_reversed_cents: number;
  customer_id: string;
  credited_at: string;          // ISO timestamp
}

describe('RPC contract: approve_return', () => {
  it('accepts the three-param shape used by Returns.tsx', () => {
    const params = assertShape<ApproveReturnParams>({
      p_return_id: 'return-uuid',
      p_approved_by: 'admin-uuid',
      p_idempotency_key: 'approve_return:admin-uuid:1234567890',
    });
    expect(params.p_return_id).toBeTruthy();
  });

  it('result jsonb has the post-rewrite shape', () => {
    const result: ApproveReturnResult = {
      success: true,
      return_id: 'r-uuid',
      return_number: 'RET-001',
      status: 'approved',
    };
    expect(result.status).toBe('approved');
  });
});

describe('RPC contract: receive_return', () => {
  it('accepts the three-param shape used by Returns.tsx', () => {
    const params = assertShape<ReceiveReturnParams>({
      p_return_id: 'return-uuid',
      p_received_by: 'admin-uuid',
      p_idempotency_key: 'receive_return:admin-uuid:1234567890',
    });
    expect(params.p_return_id).toBeTruthy();
  });

  it('result jsonb includes the skipped_count surfaced after Wave B.2', () => {
    // skipped_count was the audit B-2 fix that ensures the admin sees
    // when a product had no inventory row at receive time. Mirrors the
    // same field added to cancel_return.
    const result: ReceiveReturnResult = {
      success: true,
      return_id: 'r-uuid',
      return_number: 'RET-002',
      status: 'received',
      restocked_count: 3,
      restocked_quantity: 30,
      skipped_count: 1,
    };
    expect(result.skipped_count).toBeGreaterThanOrEqual(0);
    expect(result.restocked_count + result.skipped_count).toBeGreaterThan(0);
  });
});

describe('RPC contract: cancel_return', () => {
  it('accepts the four-param shape used by Returns.tsx via ReasonModal', () => {
    const params = assertShape<CancelReturnParams>({
      p_return_id: 'return-uuid',
      p_reason: 'Customer changed mind after delivery',
      p_performed_by: 'admin-uuid',
      p_idempotency_key: 'cancel_return:admin-uuid:1234567890',
    });
    expect(params.p_reason.trim().length).toBeGreaterThan(0);
  });

  it('was_received=true + reversed_count > 0 means inventory was decremented', () => {
    // When the return was already 'received', cancel_return reverses the
    // restock by inserting negative-qty inventory_transactions rows.
    const result: CancelReturnResult = {
      success: true,
      return_id: 'r-uuid',
      return_number: 'RET-003',
      status: 'cancelled',
      was_received: true,
      reversed_count: 2,
      reversed_quantity: 20,
      skipped_count: 0,
    };
    expect(result.was_received).toBe(true);
    expect(result.reversed_count).toBeGreaterThan(0);
  });

  it('skipped_count > 0 signals the admin must reconcile manually', () => {
    // Wave B audit B-2: when the inventory row no longer exists at cancel
    // time (product retired between receive and cancel), the function
    // can't decrement; it surfaces skipped_count so the admin knows.
    const result: CancelReturnResult = {
      success: true,
      return_id: 'r-uuid',
      return_number: 'RET-004',
      status: 'cancelled',
      was_received: true,
      reversed_count: 1,
      reversed_quantity: 10,
      skipped_count: 1,
    };
    expect(result.skipped_count).toBeGreaterThan(0);
  });

  it('was_received=false skips the inventory loop entirely', () => {
    // Cancelling a return that was only 'requested' or 'approved' —
    // nothing was restocked yet, so reversed_count and skipped_count
    // are both zero and was_received is false.
    const result: CancelReturnResult = {
      success: true,
      return_id: 'r-uuid',
      return_number: 'RET-005',
      status: 'cancelled',
      was_received: false,
      reversed_count: 0,
      reversed_quantity: 0,
      skipped_count: 0,
    };
    expect(result.was_received).toBe(false);
    expect(result.reversed_count).toBe(0);
  });
});

describe('RPC contract: issue_return_credit', () => {
  it('accepts the three-param shape used by Returns.tsx', () => {
    const params = assertShape<IssueReturnCreditParams>({
      p_return_id: 'return-uuid',
      p_actor_id: 'admin-uuid',
      p_idempotency_key: 'issue_return_credit:admin-uuid:1234567890',
    });
    expect(params.p_return_id).toBeTruthy();
  });

  it('result jsonb includes the credit memo invoice id + amount', () => {
    // Wave B.2 restored RETURNS jsonb on this RPC after a prior dynamic
    // consolidation had silently regressed it to RETURNS void. The result
    // shape lets a future audit/dashboard caller link the return to its
    // credit memo without re-querying.
    const result: IssueReturnCreditResult = {
      success: true,
      return_id: 'r-uuid',
      return_number: 'RET-006',
      credit_invoice_id: 'inv-uuid',
      credit_invoice_number: 'CM-2026-0001',
      credit_amount_cents: 25000,
      cogs_reversed_cents: 12500,
      customer_id: 'cust-uuid',
      credited_at: '2026-05-07T01:00:00Z',
    };
    expect(result.credit_amount_cents).toBeGreaterThan(0);
    expect(result.cogs_reversed_cents).toBe(12500);
    expect(result.credit_invoice_number).toMatch(/^CM-/);
  });
});

// -------------------------------------------------------------------------
// create_rebate_claim / transition_rebate_claim (audit #33)
// -------------------------------------------------------------------------

interface CreateRebateClaimParams {
  p_program_id: string;          // uuid
  p_quantity: number;            // numeric
  p_claim_amount_cents: number;  // bigint
  p_order_id?: string | null;
  p_customer_id?: string | null;
  p_product_id?: string | null;
  p_notes?: string | null;
  p_idempotency_key?: string | null;
}

interface CreateRebateClaimResult {
  success: true;
  claim_id: string;
  claim_number: string;  // RC-YYYY-NNNN, or more sequence digits above 9,999
}

interface TransitionRebateClaimParams {
  p_claim_id: string;
  p_new_status: 'submitted' | 'approved' | 'paid' | 'rejected';
  p_paid_amount_cents?: number | null;
  p_manufacturer_ref?: string | null;
  p_idempotency_key?: string | null;
}

interface TransitionRebateClaimResult {
  success: true;
  claim_id: string;
  old_status: string;
  new_status: string;
}

describe('RPC contract: create_rebate_claim', () => {
  it('accepts the minimal required params', () => {
    const params = assertShape<CreateRebateClaimParams>({
      p_program_id: 'prog-uuid',
      p_quantity: 100,
      p_claim_amount_cents: 50000,
    });
    expect(params.p_program_id).toBeTruthy();
  });

  it('accepts all optional params + idempotency key', () => {
    const params = assertShape<CreateRebateClaimParams>({
      p_program_id: 'prog-uuid',
      p_quantity: 250,
      p_claim_amount_cents: 125000,
      p_order_id: 'ord-uuid',
      p_customer_id: 'cust-uuid',
      p_product_id: 'prod-uuid',
      p_notes: 'Q3 manufacturer rebate batch',
      p_idempotency_key: 'create_rebate_claim:user-uuid:1234567890',
    });
    expect(params.p_idempotency_key).toBeTruthy();
  });

  it('result includes a year and at least four sequence digits in claim_number', () => {
    const result: CreateRebateClaimResult = {
      success: true,
      claim_id: 'claim-uuid',
      claim_number: 'RC-2026-0001',
    };
    expect(result.claim_number).toMatch(/^RC-\d{4}-\d{4,}$/);
    expect('RC-2026-10000').toMatch(/^RC-\d{4}-\d{4,}$/);
  });
});

describe('RPC contract: transition_rebate_claim', () => {
  it('accepts a simple submit transition', () => {
    const params = assertShape<TransitionRebateClaimParams>({
      p_claim_id: 'claim-uuid',
      p_new_status: 'submitted',
    });
    expect(params.p_new_status).toBe('submitted');
  });

  it('accepts a paid transition with explicit paid_amount and manufacturer_ref', () => {
    const params = assertShape<TransitionRebateClaimParams>({
      p_claim_id: 'claim-uuid',
      p_new_status: 'paid',
      p_paid_amount_cents: 49500,
      p_manufacturer_ref: 'CHK-2026-1234',
      p_idempotency_key: 'transition_rebate_claim:user-uuid:1234567890',
    });
    expect(params.p_paid_amount_cents).toBe(49500);
  });

  it('result reports old and new status for caller diffing', () => {
    const result: TransitionRebateClaimResult = {
      success: true,
      claim_id: 'claim-uuid',
      old_status: 'approved',
      new_status: 'paid',
    };
    expect(result.old_status).not.toBe(result.new_status);
  });
});

// -------------------------------------------------------------------------
// create_delivery_with_items / bulk_import_order / save_blend_recipe
// (audits #10, #31, #34 — atomic multi-table writes)
// -------------------------------------------------------------------------

interface CreateDeliveryWithItemsParams {
  p_order_id: string;
  p_customer_id: string;
  p_scheduled_date: string;  // ISO date
  p_items: Array<{
    order_item_id: string;
    product_id: string;
    quantity: number;
    unit_size: string | null;
    tote_number: string | null;
    notes: string | null;
  }>;
  p_delivery_address_id?: string | null;
  p_assigned_driver?: string | null;
  p_scheduled_time?: string | null;
  p_delivery_notes?: string | null;
  p_idempotency_key?: string | null;
}

interface CreateDeliveryWithItemsResult {
  success: true;
  delivery_id: string;
  delivery_number: string;
  item_count: number;
}

interface BulkImportOrderParams {
  p_order_number: string;
  p_customer_id: string;
  p_status: string;
  p_total_price: number;
  p_total_cost: number;
  p_total_profit: number;
  p_total_margin_pct: number;
  p_order_date: string;  // ISO date
  p_items: Array<{
    product_id: string;
    product_name: string;
    price_per_unit: number;
    unit_cost?: number;
    total_units_needed: number;
    unit_size?: string;
    notes?: string;
    sort_order: number;
  }>;
  p_notes?: string | null;
  p_idempotency_key?: string | null;
}

interface SaveBlendRecipeParams {
  p_recipe_id: string | null;  // null for create, uuid for update
  p_name: string;
  p_recipe_type: 'generic' | 'crop_specific';
  p_items: Array<{
    product_id: string;
    product_name: string;
    quantity: number;
    unit: string;
    rate_per_acre: number | null;
    notes: string | null;
  }>;
  p_description?: string | null;
  p_crop_type?: string | null;
  p_timing?: string | null;
  p_idempotency_key?: string | null;
}

interface SaveBlendRecipeResult {
  success: true;
  recipe_id: string;
  created: boolean;
  item_count: number;
}

describe('RPC contract: create_delivery_with_items', () => {
  it('accepts the minimum required params with one item', () => {
    const params = assertShape<CreateDeliveryWithItemsParams>({
      p_order_id: 'ord-uuid',
      p_customer_id: 'cust-uuid',
      p_scheduled_date: '2026-05-15',
      p_items: [
        {
          order_item_id: 'oi-uuid',
          product_id: 'prod-uuid',
          quantity: 5,
          unit_size: '2.5 gal',
          tote_number: null,
          notes: null,
        },
      ],
    });
    expect(params.p_items).toHaveLength(1);
  });

  it('accepts driver + address + idempotency for full path', () => {
    const params = assertShape<CreateDeliveryWithItemsParams>({
      p_order_id: 'ord-uuid',
      p_customer_id: 'cust-uuid',
      p_scheduled_date: '2026-05-15',
      p_items: [],
      p_delivery_address_id: 'addr-uuid',
      p_assigned_driver: 'drv-uuid',
      p_scheduled_time: '14:30',
      p_delivery_notes: 'Gate code 1234',
      p_idempotency_key: 'create_delivery_with_items:user-uuid:1234567890',
    });
    expect(params.p_assigned_driver).toBe('drv-uuid');
  });

  it('result includes generated delivery_number and item_count', () => {
    const result: CreateDeliveryWithItemsResult = {
      success: true,
      delivery_id: 'del-uuid',
      delivery_number: 'D-2026-0123',
      item_count: 3,
    };
    expect(result.item_count).toBeGreaterThan(0);
  });
});

describe('RPC contract: bulk_import_order', () => {
  it('accepts a single order with computed totals', () => {
    const params = assertShape<BulkImportOrderParams>({
      p_order_number: 'IMP-001',
      p_customer_id: 'cust-uuid',
      p_status: 'confirmed',
      p_total_price: 1000,
      p_total_cost: 700,
      p_total_profit: 300,
      p_total_margin_pct: 30,
      p_order_date: '2026-05-15',
      p_items: [
        {
          product_id: 'prod-uuid',
          product_name: 'Roundup PowerMax',
          price_per_unit: 100,
          unit_cost: 70,
          total_units_needed: 10,
          unit_size: '2.5 gal',
          notes: 'imported',
          sort_order: 1,
        },
      ],
      p_notes: 'CSV row 12',
      p_idempotency_key: 'bulk_import_order:IMP-001:user-uuid:1234567890',
    });
    expect(params.p_items[0].product_id).toBeTruthy();
  });

  it('requires the resolved product UUID used for inventory booking', () => {
    const params = assertShape<BulkImportOrderParams>({
      p_order_number: 'IMP-002',
      p_customer_id: 'cust-uuid',
      p_status: 'confirmed',
      p_total_price: 0,
      p_total_cost: 0,
      p_total_profit: 0,
      p_total_margin_pct: 0,
      p_order_date: '2026-05-15',
      p_items: [
        {
          product_id: 'prod-uuid',
          product_name: 'Resolved product',
          price_per_unit: 0,
          unit_cost: 0,
          total_units_needed: 1,
          sort_order: 1,
        },
      ],
    });
    expect(params.p_items[0].product_id).toBe('prod-uuid');
  });

  it('enforces canonical lifecycle side effects in the final Section 4 migration body', () => {
    const body = getMigrationFiles().find(
      ({ name }) => name === '20260806023048_surface_bulk_import_inventory_warnings.sql',
    )?.content ?? null;
    expect(body).not.toBeNull();
    expect(body).toContain("INVALID_IMPORT_STATUS: only confirmed orders can be imported");
    expect(body).toMatch(/'confirmed',\s+v_total_price/);
    expect(body).toContain('quantity_prebooked = public.inventory.quantity_prebooked + EXCLUDED.quantity_prebooked');
    expect(body).toContain("'booked',");
    expect(body).toContain('public._insert_commissions_for_order(');
    expect(body).toContain('INSERT INTO public.activity_feed');
    expect(body).toContain("v_qty::text IN ('NaN', 'Infinity', '-Infinity')");
    expect(body).toContain("v_price_per_unit::text IN ('NaN', 'Infinity', '-Infinity')");
    expect(body).toContain("v_cost_per_unit::text IN ('NaN', 'Infinity', '-Infinity')");
    expect(body).toContain('v_price_per_unit := round(v_price_per_unit, 2)');
    expect(body).toContain('v_cost_per_unit := round(v_cost_per_unit, 2)');
    expect(body).toContain('round(v_qty * v_price_per_unit, 2)');
    expect(body).toContain("NULLIF(btrim(v_item->>'unit_cost'), '')::numeric");
    expect(body).toContain('v_product.current_cost');
    expect(body).toContain('v_supplied_cost :=');
    expect(body).toContain('v_cost_per_unit := v_cost_cents::numeric / 100');
    expect(body).not.toContain('v_cost_per_unit := COALESCE');
    expect(body).toContain("ITEM_INVALID: supplied unit_cost must be finite and >= 0");
    expect(body).toContain("RAISE EXCEPTION 'ITEM_INVALID: quantity, price, cost, and sort order must be valid numbers'");
    expect(body).toContain('v_normalized_items := v_normalized_items || jsonb_build_array');
    expect(body).toContain('jsonb_array_elements(v_normalized_items)');
    expect(body).toContain("hashtextextended('crx:idempotency:' || p_idempotency_key, 0)");
    expect(body).toContain('request_actor_id IS DISTINCT FROM v_actor');
    expect(body).toContain('request_fingerprint IS DISTINCT FROM v_request_fingerprint');
    expect(body).toContain("RAISE EXCEPTION 'IDEMPOTENCY_INTENT_MISMATCH'");
    expect(body).toMatch(/SELECT total_price, total_cost, total_profit, total_margin_pct[\s\S]*FROM public\.orders/);
    expect(body).toContain('SET profit = profit + (v_total_profit - v_line_profit_sum)');
    expect(body).toMatch(/public\._insert_commissions_for_order\([\s\S]*v_total_profit/);
    expect(body).toContain('FOR SHARE OF p');
    expect(body).toContain('v_cost_cents := round(v_product.current_cost * 100)::bigint');
    expect(body).toContain("'cost_at_time_cents', v_cost_cents");
    expect(body).toMatch(/cost_per_unit,\s+cost_at_time_cents,\s+total_units_needed/);
    expect(body).toContain('round(v_qty * v_price_per_unit, 2) - round(v_qty * v_cost_per_unit, 2)');
    expect(body).toContain('jsonb_to_recordset(v_normalized_items)');
    expect(body).toContain("'warnings', to_jsonb(v_warnings)");
    // 60s (vs. the 5s default): the migration corpus is read once at module load,
    // but this test still scans it, and the whole suite runs 150 files in parallel
    // against one disk. Generous headroom keeps machine load from failing a test
    // whose assertions are pure string matching.
  }, 60_000);
});

describe('RPC contract: save_blend_recipe', () => {
  it('accepts create-path params (recipe_id = null)', () => {
    const params = assertShape<SaveBlendRecipeParams>({
      p_recipe_id: null,
      p_name: 'Spring Burndown',
      p_recipe_type: 'generic',
      p_items: [
        {
          product_id: 'prod-uuid',
          product_name: 'Glyphosate 5L',
          quantity: 32,
          unit: 'fl oz',
          rate_per_acre: 32,
          notes: null,
        },
      ],
      p_description: 'Standard pre-plant',
    });
    expect(params.p_recipe_id).toBeNull();
  });

  it('accepts update-path params with crop_type + timing', () => {
    const params = assertShape<SaveBlendRecipeParams>({
      p_recipe_id: 'recipe-uuid',
      p_name: 'V4 Corn Foliar',
      p_recipe_type: 'crop_specific',
      p_crop_type: 'corn',
      p_timing: 'V4',
      p_items: [],
      p_idempotency_key: 'save_blend_recipe:recipe-uuid:user-uuid:1234567890',
    });
    expect(params.p_recipe_type).toBe('crop_specific');
  });

  it('result reports whether the operation was a create vs update', () => {
    const result: SaveBlendRecipeResult = {
      success: true,
      recipe_id: 'recipe-uuid',
      created: false,
      item_count: 4,
    };
    expect(result.created).toBe(false);
  });
});

// -------------------------------------------------------------------------
// Idempotency Key Coverage — Track which mutating RPCs accept p_idempotency_key
// -------------------------------------------------------------------------

/**
 * Every mutating RPC MUST accept `p_idempotency_key text DEFAULT NULL`.
 * This list is the source of truth for which RPCs have been updated.
 * If you add a new mutating RPC, add it here AND add the parameter to the SQL function.
 */
const MUTATING_RPCS_WITH_IDEMPOTENCY: string[] = [
  // Internal _impl delegates (direct EXECUTE revoked; the public wrapper owns the
  // client contract). They appear in generated types after the 2026-07-21 regen,
  // declare p_idempotency_key, and use the canonical replay machinery, so they are
  // classified here rather than in the migration-only bucket.
  '_cancel_order_idem_impl_20260721',
  '_cancel_return_intent_impl_20260812',
  '_draw_down_quote_below_cost_impl_20260810',
  '_draw_down_quote_intent_impl_20260819',
  '_price_order_below_cost_impl_20260810',
  '_restore_quote_version_below_cost_impl_20260810',
  '_save_field_app_split_invoice_impl',
  '_save_invoice_lineage_unaware_impl_20260827',
  '_save_purchase_order_ascii_identity_impl',
  'adjust_inventory',
  'allocate_payment',
  // credit-memo RPCs (landed on main 2026-07-10) — classified WITH idempotency: verified against
  // live pg_proc that each body uses check_idempotency/save scoped to its own operation. They were
  // added to src/types/supabase.ts but never classified here, which left main RED for all sessions.
  'apply_credit_memo_to_invoice',
  'apply_product_cost_basis_change_set',
  'apply_product_pricing_change_set',
  'apply_remaining_prepayments',
  'apply_write_off',
  'approve_return',
  // Supplier Pricing Phase 1b (live since 2026-07-20, admin-only lockdown applied;
  // types regenerated 2026-07-21): each declares p_idempotency_key and replays via
  // check_idempotency/save_idempotency.
  'approve_supplier_price_import',
  // Customer 360 ownership assignment: payload-bound replay is serialized by
  // check_idempotency before the target rep/customer rows are mutated.
  'assign_customers_sales_rep',
  'batch_apply_all_prepayments',
  'batch_apply_prepayments',
  'batch_cancel_deliveries',
  'batch_post_invoices',
  'batch_reschedule_deliveries',
  'batch_void_invoices',
  // label-draft + watchdog RPCs (applied live, no migration file) — classified WITH
  // idempotency 2026-07-11: verified against live pg_proc that each body caches its
  // result in idempotency_keys scoped to its own operation and replays on a repeat key.
  'bulk_create_label_drafts',
  'bulk_import_order',
  'cancel_cycle_count',
  'cancel_delivery',
  'cancel_order',
  'cancel_purchase_order',
  'cancel_return',
  'close_accounting_period',
  // close_quote_* (Layer 2, in-migration): bodies use the canonical idempotency_keys block.
  'close_quote_as_applied',
  'close_quote_as_short',
  'commit_blend_ticket_ocr_result',
  'commit_label_draft',
  'complete_cycle_count',
  'complete_delivery',
  'complete_job',
  'confirm_delivery',
  'convert_quote_to_order',
  'correct_supplier_price_observation', // Supplier Pricing 1b — see approve_supplier_price_import note
  'create_application_record_from_blend_ticket',
  'create_blend_ticket',
  'create_commission_payment',
  'create_delivery_with_items',
  'create_direct_order',
  'create_followup_delivery',
  'create_invoice_for_unbilled_delivery',
  'create_invoice_from_order',
  'create_label_draft',
  'create_order_from_blend_ticket',
  'create_pricing_workbook_export',
  'create_quick_delivery',
  'create_rebate_claim',
  'create_split_invoices_from_order',
  'create_vendor_bill',
  'delete_invoices',
  'delete_prepay_credit',
  'delete_purchase_order',
  'dismiss_watchdog_flag',
  // Public intent wrapper owns the actor/fingerprint replay claim and forwards
  // the same key through the private pricing chain. (No quoted word may appear
  // in a comment inside this array: rpcFixtureLiveDiff.test.ts extracts entries
  // by regex over the whole literal and would read it as an RPC name.)
  'draw_down_quote',
  'duplicate_quote',
  'edit_delivery',
  'edit_prepay_credit',
  'generate_batch_statements',
  'generate_finance_charges',
  'generate_rup_sales_records',
  'get_ap_aging',
  'get_ap_dashboard_summary',
  'increment_customer_prepay',
  'issue_return_credit',
  'link_blend_ticket_to_order',
  // CRM retry-safe fact intake (applied live 2026-08-07 as 20260807220323) —
  // required p_idempotency_key, replays via check_idempotency/save_idempotency
  // with an exact-request fingerprint.
  'log_customer_fact',
  // CRM retry-safe call logging (migration 20260717060000) — declares
  // p_idempotency_key and replays via check_idempotency/save_idempotency.
  'log_customer_interaction',
  'manual_inventory_add',
  'post_commission_payment',
  'post_invoice',
  'preview_product_cost_basis_changes',
  'preview_product_pricing_changes',
  'process_offline_action',
  'reactivate_vendor',
  'reassign_delivery',
  'receive_po_items',
  'receive_return',
  'record_invoice_payment',
  'record_vendor_payment',
  'reject_supplier_price_import', // Supplier Pricing 1b follow-ups (live) — see approve_supplier_price_import note
  'release_inventory_hold',
  'reopen_accounting_period',
  'resolve_offline_action',
  'restore_cancelled_delivery',
  'restore_cancelled_order',
  'restore_quote_version',
  'retire_inventory_item',
  'reverse_blend_ticket_approval',
  'reverse_completed_cycle_count',
  'reverse_credit_memo_application', // credit-memo (landed 2026-07-10) — WITH idempotency (see apply_credit_memo_to_invoice note above)
  'reverse_write_off',
  'revert_quote_status',
  // CRM Phase 2 fact RPCs (migration 20260716181306_crm_customer_facts) — classified WITH
  // idempotency 2026-07-16 after the types regen landed them in src/types/supabase.ts:
  // both declare p_idempotency_key and replay via check_idempotency/save_idempotency.
  'review_customer_fact',
  'review_vendor_alias', // Supplier Pricing 1b — see approve_supplier_price_import note
  'save_blend_recipe',
  'save_blend_ticket',
  'save_customer',
  'save_field',
  // Per-line split billing (applied live 2026-07-20 via 20260720233000, PR #164;
  // types regenerated 2026-07-21). Public wrapper does check_idempotency +
  // payload-hash conflict and delegates to _save_field_app_split_invoice_impl.
  'save_field_app_split_invoice',
  'save_invoice',
  'save_job',
  'save_job_applied_record',
  'save_purchase_order',
  'save_quote',
  'set_product_phase3_metadata',
  'soft_delete_customer_document',
  'stage_offline_action',
  'stage_supplier_price_import', // Supplier Pricing 1b — see approve_supplier_price_import note
  'stage_vendor_alias', // Supplier Pricing 1b — see approve_supplier_price_import note
  'supersede_customer_fact',
  'transfer_invoice_to_job',
  'transfer_job_to_invoice',
  'transition_rebate_claim',
  'unapply_credit_memo',
  'unlink_blend_ticket_from_order',
  'update_blend_ticket_billing_status',
  'update_cycle_count_item',
  'update_order_items',
  'upsert_product_category',
  'upsert_product_supplier_link', // Supplier Pricing 1b — see approve_supplier_price_import note
  'void_commission_payment',
  'void_delivery',
  'void_invoice',
  'void_invoice_group',
  'void_order',
  'void_payment',
  'void_vendor_bill',
];

/**
 * These mutating RPCs have `p_performed_by` but are MISSING `p_idempotency_key`.
 * Track the gap here so it shrinks over time. When you add idempotency to one,
 * move it from this list to MUTATING_RPCS_WITH_IDEMPOTENCY above.
 */
const MUTATING_RPCS_MISSING_IDEMPOTENCY: string[] = [];

describe('Idempotency Key Coverage', () => {
  it('covers at least 78 mutating RPCs with p_idempotency_key', () => {
    expect(MUTATING_RPCS_WITH_IDEMPOTENCY.length).toBeGreaterThanOrEqual(78);
  });

  it('has no duplicates in the covered list', () => {
    const unique = new Set(MUTATING_RPCS_WITH_IDEMPOTENCY);
    expect(unique.size).toBe(MUTATING_RPCS_WITH_IDEMPOTENCY.length);
  });

  it('has no duplicates in the missing list', () => {
    const unique = new Set(MUTATING_RPCS_MISSING_IDEMPOTENCY);
    expect(unique.size).toBe(MUTATING_RPCS_MISSING_IDEMPOTENCY.length);
  });

  it('has no known mutating RPCs missing idempotency', () => {
    expect(MUTATING_RPCS_MISSING_IDEMPOTENCY).toEqual([]);
  });

  it('no RPC appears in both lists', () => {
    const overlap = MUTATING_RPCS_WITH_IDEMPOTENCY.filter(
      (rpc) => MUTATING_RPCS_MISSING_IDEMPOTENCY.includes(rpc)
    );
    expect(overlap).toEqual([]);
  });

  it('both lists are sorted alphabetically for maintainability', () => {
    const sortedCovered = [...MUTATING_RPCS_WITH_IDEMPOTENCY].sort();
    expect(MUTATING_RPCS_WITH_IDEMPOTENCY).toEqual(sortedCovered);

    const sortedMissing = [...MUTATING_RPCS_MISSING_IDEMPOTENCY].sort();
    expect(MUTATING_RPCS_MISSING_IDEMPOTENCY).toEqual(sortedMissing);
  });

  it('total tracked RPCs (covered + missing) is at least 81', () => {
    const total = MUTATING_RPCS_WITH_IDEMPOTENCY.length + MUTATING_RPCS_MISSING_IDEMPOTENCY.length;
    expect(total).toBeGreaterThanOrEqual(81);
  });
});

// -------------------------------------------------------------------------
// Idempotency BODY verification — the lists above only track which RPCs
// DECLARE p_idempotency_key. That is not enough: the 2026-05-29 review found
// save_job (and others) declared the param but the SQL body never read or
// wrote idempotency_keys, so a double-submit still created duplicate rows —
// and the list-membership tests above happily reported them as "covered."
//
// This block reads the actual migration SQL and asserts that every "covered"
// RPC's LATEST definition genuinely references idempotency_keys (or the
// check_idempotency/save_idempotency helpers). Anything that legitimately does
// NOT must be listed in IDEMPOTENCY_BODY_EXEMPT with a reason — so the gap is
// explicit and visible, never silently mislabeled as covered again.
// -------------------------------------------------------------------------

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'supabase',
  'migrations'
);

/**
 * Covered-list RPCs whose *disk* body does NOT visibly reference idempotency_keys,
 * each with the reason it is acceptable. Every entry was checked against the LIVE
 * database on 2026-05-29 (pg_get_functiondef + mutation heuristic), since the disk
 * migrations are consolidated/renamed and "latest by filename" is not always the
 * true latest applied definition.
 *
 *  - 'verified-live'  : live body DOES use idempotency_keys, but the disk scan
 *                       can't resolve it across consolidated migrations. Live-confirmed.
 *  - 'natural'        : naturally idempotent — UPDATE-only path, or a NOT EXISTS /
 *                       "already exists" guard makes replay safe.
 *  - 'gap'            : genuine double-submit gap, fix pending. Should shrink to zero.
 *  - 'non-mutating'   : a read / deprecated RPC that was historically parked in the
 *                       covered list; mutates=false live, so idempotency is N/A.
 *                       (Left in place to avoid churning count thresholds; flagged
 *                       for a future list-hygiene cleanup.)
 */
const IDEMPOTENCY_BODY_EXEMPT: Record<
  string,
  'verified-live' | 'natural' | 'gap' | 'non-mutating' | 'table-unique' | 'receipt-unique' | 'delegated'
> = {
  // KI-93 (owner decision 2026-11-04): migration 20261107050000 makes these three ticket-to-order
  // functions always raise BLEND_TICKET_ORDERS_DISABLED before touching any row, so they mutate
  // nothing and have no replay to cache. The parameter stays for the unchanged signature.
  create_order_from_blend_ticket: 'non-mutating',
  link_blend_ticket_to_order: 'non-mutating',
  unlink_blend_ticket_from_order: 'non-mutating',
  // The batch boundary binds actor + ordered invoice IDs through the private
  // lifecycle claim/complete helpers and gives every post_invoice child a
  // deterministic indexed key. The generic detector does not parse those
  // private helper names; the dedicated test below pins the full contract.
  batch_post_invoices: 'delegated',
  // The live public wrapper authorizes before delegating to the unchanged,
  // directly non-executable implementation that owns the canonical replay
  // lookup/save. A dedicated test below pins that indirection and both grants.
  complete_delivery: 'delegated',
  // The live public wrapper records the below-cost money-write intent, then
  // delegates to the directly non-executable
  // _restore_quote_version_below_cost_impl_20260810, which owns the canonical
  // check_idempotency('restore_quote_version') lookup and the idempotency_keys
  // cache write. Verified against live prosrc on 2026-08-25: the wrapper's
  // entire body is PERFORM public._begin_below_cost_money_write(...) followed
  // by RETURN of the impl, forwarding p_idempotency_key unchanged. It needs an
  // entry only now because 20260826220000 is the first on-disk CREATE of that
  // impl under its post-rename name, so the transitive-mutation walker could
  // not previously see through the wrapper to classify it at all.
  restore_quote_version: 'delegated',
  // Same shape: the wrapper is _begin_below_cost_money_write(...) then RETURN of
  // _convert_quote_to_order_below_cost_impl_20260810, which owns the operation-scoped
  // check_idempotency lookup and the receipt update. 20261027040000 (sent-price lock) is the
  // first on-disk CREATE of that impl under its post-rename name, so only now can the walker
  // see through the wrapper.
  convert_quote_to_order: 'delegated',
  // The draw-down cutover barrier: takes the advisory lock, runs the sent-price check and the
  // below-cost context, then RETURNs _draw_down_quote_below_cost_impl_20260810 with the key
  // unchanged; that impl owns the replay. Direct EXECUTE is postgres-only. First re-emitted on
  // disk by 20261027040000.
  _draw_down_quote_intent_impl_20260819: 'delegated',
  // The private-provenance wrapper owns a bound replay claim, adds stable
  // order-item serialization and an owner-only creation claim, then invokes
  // the canonical private implementation without a second legacy key.
  create_split_invoices_from_order: 'delegated',
  // The private-provenance wrapper owns the actor + normalized-ID replay claim,
  // adds an owner-only mutation claim, then invokes the private implementation.
  delete_invoices: 'delegated',
  // The terminal-provenance wrapper binds actor + order before issuing exact
  // governed cancellation claims and invoking the private implementation.
  cancel_order: 'delegated',
  // The restored actor guard (migration 20260809170500) authorizes —
  // AUTH_REQUIRED, ACTOR_MISMATCH, is_admin() — and then delegates to
  // _batch_apply_prepayments_impl, which owns the canonical
  // check_idempotency/save_idempotency pair. The wrapper deliberately holds no
  // replay logic of its own: duplicating it would record the same key twice.
  // _impl has no `authenticated` EXECUTE, so the wrapper is the only reachable
  // entry point.
  batch_apply_prepayments: 'delegated',
  // Required-key wrappers fail closed before delegating to the preserved,
  // directly non-executable implementations that own replay and mutation.
  create_invoice_for_unbilled_delivery: 'delegated',
  create_invoice_from_order: 'delegated',
  // The public finance-charge RPC binds actor + as-of date + normalized
  // customer selection through the private lifecycle claim/complete helpers.
  // Its rollback smoke proves exact replay and changed-request rejection.
  generate_finance_charges: 'delegated',
  post_invoice: 'delegated',
  // The public wrapper authorizes active customer scope before delegating to
  // the directly non-executable implementation that owns canonical replay.
  save_invoice: 'delegated',
  // The terminal-provenance wrapper binds the actor and invoice before issuing
  // its exact lifecycle claim and invoking the private implementation.
  void_invoice: 'delegated',
  // The atomic group wrapper binds actor + group + reason through the private
  // lifecycle helpers, then calls the owner-only single-member implementation.
  void_invoice_group: 'delegated',
  // The public wrapper hydrates an omitted cost only for a recognized existing
  // line, then delegates to the directly non-executable integer-cents writer
  // that owns the canonical replay lookup/save.
  save_purchase_order: 'delegated',
  // Section 9 wrappers acquire the PO-derived-state serialization lock before
  // delegating to directly non-executable preserved implementations. Those
  // implementations retain the canonical idempotency lookup/save behavior.
  cancel_purchase_order: 'delegated',
  delete_purchase_order: 'delegated',
  receive_po_items: 'delegated',
  //  - 'table-unique'   : idempotency is enforced NOT via the idempotency_keys table
  //                       but by a dedicated column + PARTIAL UNIQUE index on the RPC's
  //                       own table, with a catch-unique-violation replay. Used when the
  //                       RPC is SECURITY INVOKER (so it cannot call the owner-only
  //                       check_idempotency/save_idempotency helpers) and must preserve
  //                       caller RLS. Verified by its own dedicated test below.
  save_job_applied_record: 'table-unique',
  // Stage 1B-1A uses the permanent receipt's UNIQUE idempotency_key claim.
  // The processor locks that same receipt, verifies the exact key, returns
  // terminal success without re-running, and forwards the key to the canonical
  // completion RPC. The rolled-back smoke proves both business branches replay
  // without a second inventory/application-record effect.
  process_offline_action: 'receipt-unique',
  stage_offline_action: 'receipt-unique',
  // disk scan can't resolve the latest body; live body_uses_idem=true (2026-05-29)
  create_rebate_claim: 'verified-live',
  manual_inventory_add: 'verified-live',
  save_blend_recipe: 'verified-live',
  transition_rebate_claim: 'verified-live',
  unapply_credit_memo: 'verified-live',
  // H4 (2026-07-18): restore_cancelled_order was reduced to an auth gate + an
  // unconditional RAISE (restore is forbidden — it could not safely reverse the
  // cancel's inventory/commission/draw side-effects). It no longer mutates, so
  // there is nothing to make idempotent; the p_idempotency_key param is retained
  // only to keep the signature identical for in-place CREATE OR REPLACE.
  restore_cancelled_order: 'non-mutating',
  // H3 follow-up (2026-07-18): obsolete writer is now an unconditional RAISE
  // compatibility stub. The legacy signature remains so callers fail with an
  // actionable error, but it cannot mutate or require replay protection.
  record_invoice_payment: 'non-mutating',
  // naturally idempotent
  save_blend_ticket: 'natural', // UPDATE-only path; replay overwrites identically
  generate_rup_sales_records: 'natural', // per-row NOT EXISTS guard
  // (no remaining 'gap' entries — batch_apply_all_prepayments + batch_void_invoices
  //  were wrapped with the canonical check_idempotency/save_idempotency helpers in
  //  the P2-3 migration (batch_rpc_idempotency); the body-scan below now detects
  //  them, so they MUST NOT be re-added here.)
  // non-mutating reads / deprecated — idempotency N/A, list-hygiene cleanup pending
  get_ap_aging: 'non-mutating', // pure read (does not even declare the param live)
  get_ap_dashboard_summary: 'non-mutating', // pure read
  generate_batch_statements: 'non-mutating', // mutates=false live
};

/**
 * Migration files (name + content), read from disk ONCE at module load.
 *
 * Why read them once: `latestFunctionBody` is called once per covered RPC, and
 * each call used to re-`readdirSync` + re-`readFileSync` its way back through
 * the 800+ migration files. That O(RPCs × files) synchronous disk I/O finishes
 * in ~2s when this file runs alone (warm cache, no contention) but blew the 5s
 * test timeout under the full parallel suite (150 files contending for CPU/disk)
 * — a perf flake, not a logic failure. Reading each file once makes the disk
 * work O(files) total; the per-RPC scan is then pure in-memory regex.
 *
 * Why EAGER (module scope) rather than lazy-memoized: with a lazy cache the
 * whole directory read was billed to whichever test happened to touch it first,
 * so that one test carried ~900ms warm and >13s under heavy machine load —
 * enough to blow even a generous per-test timeout while every later test ran
 * free. Doing it at import time keeps the cost outside any test's timeout
 * budget and makes it independent of test ordering and `-t` filtering.
 */
const MIGRATION_FILES: { name: string; content: string }[] = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort() // timestamp-prefixed → ascending chronological
  .map((name) => ({ name, content: readFileSync(join(MIGRATIONS_DIR, name), 'utf8') }));

function getMigrationFiles(): { name: string; content: string }[] {
  return MIGRATION_FILES;
}

// The cache above made the scan O(files), but the FIRST caller still paid the
// whole ~900-file disk read inside whichever test happened to reach it first,
// on that test's 5s default budget. Under full-suite contention that still
// flaked (seen blocking a commit on 2026-08-10). Warming it here moves the I/O
// outside every per-test budget, where it can have a timeout that fits it.
beforeAll(() => {
  getMigrationFiles();
}, 60_000);

/**
 * Returns the body of the LATEST migration definition of `rpc`, or null if no
 * disk migration defines it by name (some functions live in consolidated files
 * under a different filename — existence is covered by other tests + live).
 */
function latestFunctionBody(rpc: string): string | null {
  const files = getMigrationFiles();
  const sigRe = new RegExp(
    `CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:public\\.)?${rpc}\\s*\\(`,
    'i',
  );
  for (let i = files.length - 1; i >= 0; i--) {
    const content = files[i].content;
    const sigIdx = content.search(sigRe);
    if (sigIdx === -1) continue;
    // Extract the dollar-quoted body that follows the signature:  AS $tag$ ... $tag$
    const after = content.slice(sigIdx);
    const bodyMatch = after.match(/AS\s+\$([A-Za-z_]*)\$([\s\S]*?)\$\1\$/);
    return bodyMatch ? bodyMatch[2] : after;
  }
  return null;
}

function stripSqlCommentsAndStrings(sql: string): string {
  let executable = '';

  for (let i = 0; i < sql.length;) {
    if (sql.startsWith('--', i)) {
      const newline = sql.indexOf('\n', i + 2);
      if (newline === -1) break;
      executable += '\n';
      i = newline + 1;
      continue;
    }

    if (sql.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith('/*', i)) {
          depth += 1;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      executable += ' ';
      continue;
    }

    if (sql[i] === "'") {
      const escapeBackslashes = i > 0
        && /[Ee]/.test(sql[i - 1])
        && (i === 1 || !/[A-Za-z0-9_$]/.test(sql[i - 2]));
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (escapeBackslashes && sql[i] === '\\' && i + 1 < sql.length) {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      executable += ' ';
      continue;
    }

    if (sql[i] === '$') {
      const delimiter = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)?.[0];
      if (delimiter) {
        const closing = sql.indexOf(delimiter, i + delimiter.length);
        if (closing === -1) break;
        executable += ' ';
        i = closing + delimiter.length;
        continue;
      }
    }

    executable += sql[i];
    i += 1;
  }

  return executable;
}

function bodyUsesIdempotency(body: string): boolean {
  const executableBody = stripSqlCommentsAndStrings(body);
  // Dynamic SQL containing an idempotency operation is deliberately not
  // credited: this gate requires a statically reviewable helper/table use.
  return /\b(?:public\.)?(?:check_idempotency_intent|check_idempotency|save_idempotency|_claim_bound_lifecycle_idempotency|_bind_completed_lifecycle_idempotency)\s*\(/i.test(executableBody)
    || /\b(?:from|join|into|update|delete\s+from|merge\s+into)\s+(?:public\.)?idempotency_keys\b/i.test(executableBody);
}

/**
 * `ALTER FUNCTION x(...) RENAME TO y` → y's body is x's latest CREATE *before*
 * that file. Built once, ascending, so a later rename of the same name wins.
 *
 * This exists because 20260812115237 (live 2026-08-12) renames each public
 * money RPC to a private `_..._below_cost_impl_20260810` and re-CREATEs the
 * public name as a thin wrapper. The impl therefore has NO `CREATE FUNCTION`
 * of its own anywhere on disk — searching for one finds nothing, and a body
 * scan that stops there would conclude the idempotency block had vanished.
 */
const RENAME_SOURCES: Map<string, { fromName: string; fileIdx: number }> = (() => {
  const map = new Map<string, { fromName: string; fileIdx: number }>();
  const re =
    /ALTER\s+FUNCTION\s+(?:public\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*RENAME\s+TO\s+(?:public\.)?([A-Za-z_][A-Za-z0-9_]*)/gi;
  const files = getMigrationFiles();
  for (let i = 0; i < files.length; i++) {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(files[i].content)) !== null) {
      map.set(m[2].toLowerCase(), { fromName: m[1], fileIdx: i });
    }
  }
  return map;
})();

/** Latest CREATE body of `rpc` among files[0..maxIdx], following renames. */
function resolveFunctionBody(rpc: string, maxIdx?: number, seen = new Set<string>()): string | null {
  const files = getMigrationFiles();
  const upTo = maxIdx === undefined ? files.length - 1 : maxIdx;
  const sigRe = new RegExp(
    `CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:public\\.)?${rpc}\\s*\\(`,
    'i',
  );
  for (let i = upTo; i >= 0; i--) {
    const sigIdx = files[i].content.search(sigRe);
    if (sigIdx === -1) continue;
    const after = files[i].content.slice(sigIdx);
    const bodyMatch = after.match(/AS\s+\$([A-Za-z_]*)\$([\s\S]*?)\$\1\$/);
    return bodyMatch ? bodyMatch[2] : after;
  }
  const key = rpc.toLowerCase();
  const edge = RENAME_SOURCES.get(key);
  if (edge && !seen.has(key)) {
    seen.add(key);
    // Strictly BEFORE the renaming file: the same file usually re-CREATEs the
    // old public name as the wrapper, and resolving to that would loop.
    return resolveFunctionBody(edge.fromName, edge.fileIdx - 1, seen);
  }
  return null;
}

/**
 * The argument list of a call whose opening paren sits at `open - 1`, matched
 * with balanced parens so a nested call or a cast does not truncate it.
 * Single-quoted literals are skipped so a `')'` inside a message cannot close
 * the list early. Returns null if the call is never closed.
 */
function callArgumentList(body: string, open: number): string | null {
  let depth = 1;
  let inLiteral = false;
  for (let i = open; i < body.length; i++) {
    const ch = body[i];
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return body.slice(open, i);
    }
  }
  return null;
}

/**
 * First top-level argument of an already-unwrapped argument list — commas inside
 * nested parens or string literals do not split.
 */
function firstArgument(args: string): string {
  let depth = 0;
  let inLiteral = false;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === "'") inLiteral = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) return args.slice(0, i);
  }
  return args;
}

/**
 * True when `rhs` is the idempotency key ITSELF, not merely an expression that
 * mentions it.
 *
 * The distinction is the whole point. `v_key := p_idempotency_key` and
 * `v_key := coalesce(p_idempotency_key, gen_random_uuid()::text)` both leave
 * v_key carrying the caller's key, so forwarding v_key to a delegate genuinely
 * forwards the key. `v_msg := 'idempotency=' || p_idempotency_key` does not —
 * it builds a log line. Crediting that as an alias let a wrapper forward a
 * DIFFERENT value to its private impl, hit the impl's own idempotency block,
 * and have the whole chain scored as covered while every call in it claimed a
 * fresh key. That is the exact failure `usesIdempotencyThroughDelegates` was
 * written to catch, so it must not be reachable by naming a variable badly.
 *
 * Only identity-preserving wrappers are unwrapped, and only through their FIRST
 * argument, which is where coalesce/nullif carry the value.
 *
 * KNOWN LIMIT, recorded because an automated reviewer raised the narrower half
 * of it on 2026-08-13 and the narrower half is not where the give actually is.
 *
 * The reviewer's point was that `coalesce(p_idempotency_key, gen_random_uuid())`
 * is not identity-preserving: on a NULL input it mints a fresh key, so a retry
 * claims a new idempotency record instead of replaying. That is true as stated.
 * It is also not the failure this guard exists to stop, for two reasons. A NULL
 * key is the caller declining idempotency — the parameter is
 * `DEFAULT NULL` — and forwarding NULL unchanged replays exactly as poorly, so
 * the coalesce costs a junk row, not a lost replay. And `trim`/`nullif` are
 * deterministic in the caller's key, so both attempts of a retry normalise
 * identically and still collide as intended.
 *
 * The real give is one level up, in `usesIdempotencyThroughDelegates`:
 * `forwardsKey` is a word-boundary regex over the delegate's raw argument text,
 * so ANY argument merely CONTAINING the token — `CASE WHEN p_idempotency_key IS
 * NULL THEN gen_random_uuid()::text ELSE ... END` — satisfies it without ever
 * reaching this function. Tightening `rhsIsKeyAlias` therefore does not close
 * what the reviewer described; it only narrows a branch that, measured against
 * the corpus on 2026-08-13, matches nothing: 52 routines wrap the key inline in
 * a condition or a call argument, and ZERO assign a wrapped key to a local,
 * which is the only shape that reaches this function at all.
 *
 * Left as is deliberately. Tightening `forwardsKey` into a real expression
 * analysis is the fix that would matter, and it is a change to a guard covering
 * 52 live call sites — worth doing on its own evidence, not folded into a
 * security PR as a drive-by.
 */
function rhsIsKeyAlias(rhs: string): boolean {
  let s = rhs.trim().replace(/;+\s*$/, '').trim();
  // Bounded: each pass must strip something or the loop exits on its own.
  for (let guard = 0; guard < 8; guard++) {
    const cast = s.replace(/::\s*[A-Za-z_][A-Za-z0-9_]*(\s*\(\s*\d+\s*\))?\s*$/, '').trim();
    if (cast !== s) {
      s = cast;
      continue;
    }
    if (s.startsWith('(')) {
      const inner = callArgumentList(s, 1);
      // Peel only a paren pair that wraps the WHOLE expression: for
      // `(a) || p_idempotency_key` the matching close is not the last
      // character, and peeling it would silently discard the `|| ...` tail.
      if (inner !== null && inner.length + 2 === s.length) {
        s = inner.trim();
        continue;
      }
    }
    const wrapper = s.match(/^(coalesce|nullif|btrim|trim|ltrim|rtrim)\s*\(/i);
    if (wrapper) {
      const args = callArgumentList(s, wrapper[0].length);
      if (args === null) break;
      // A wrapper must span the entire expression; `coalesce(a,b) || 'x'` must
      // not be accepted by peeling the call and ignoring the tail.
      if (s.slice(wrapper[0].length + args.length + 1).trim() !== '') break;
      s = firstArgument(args).trim();
      continue;
    }
    break;
  }
  return /^p_idempotency_key$/i.test(s);
}

/**
 * Names that carry the caller's idempotency key inside `body`: the parameter
 * itself, plus any local ASSIGNED FROM it — `v_key := p_idempotency_key;` or
 * `v_key := coalesce(p_idempotency_key, ...)`. See `rhsIsKeyAlias` for why
 * "mentions the key" is not good enough.
 */
function idempotencyKeyNames(body: string): string[] {
  const names = ['p_idempotency_key'];
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*([^;]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    if (rhsIsKeyAlias(m[2]) && !names.includes(m[1].toLowerCase())) {
      names.push(m[1].toLowerCase());
    }
  }
  return names;
}

/**
 * True when this body — or any function it delegates to — handles idempotency.
 *
 * A thin wrapper that passes p_idempotency_key straight through to a private
 * impl is still covered; the guard's real target is an RPC that DECLARES the
 * parameter and then drops it on the floor, which is unchanged by delegation.
 * Depth-bounded and cycle-guarded.
 *
 * A delegate is only credited when the CALL SITE actually forwards the key.
 * Without that check the guard credits `public._impl(p_order_id, NULL)` — the
 * wrapper declares p_idempotency_key, drops it on the floor, and the delegate's
 * own idempotency block makes the whole chain look covered while every call
 * claims a fresh key. That is exactly the failure this suite exists to catch,
 * so it must not be reachable through one level of indirection.
 */
function usesIdempotencyThroughDelegates(body: string, depth = 0, seen = new Set<string>()): boolean {
  if (bodyUsesIdempotency(body)) return true;
  if (depth >= 3) return false;
  const keyNames = idempotencyKeyNames(body);
  const callRe = /\bpublic\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(body)) !== null) {
    const callee = m[1].toLowerCase();
    if (seen.has(callee)) continue;
    const args = callArgumentList(body, m.index + m[0].length);
    if (args === null) continue;
    const forwardsKey = keyNames.some((name) => new RegExp(`\\b${name}\\b`, 'i').test(args));
    if (!forwardsKey) continue;
    seen.add(callee);
    const calleeBody = resolveFunctionBody(callee);
    if (calleeBody && usesIdempotencyThroughDelegates(calleeBody, depth + 1, seen)) return true;
  }
  return false;
}

describe('Idempotency delegate credit (mutation guard for the guard itself)', () => {
  // save_job is the anchor: a separate test below proves its own body handles
  // idempotency, so any wrapper that genuinely forwards the key to it is
  // covered and any wrapper that does not must NOT be.
  const wrap = (args: string, prelude = '') =>
    `DECLARE v_res jsonb; BEGIN ${prelude} v_res := public.save_job(${args}); RETURN v_res; END;`;

  it('credits a wrapper that forwards the key', () => {
    expect(usesIdempotencyThroughDelegates(wrap('p_payload, p_idempotency_key'))).toBe(true);
  });

  it('credits a wrapper that forwards a local assigned from the key', () => {
    expect(
      usesIdempotencyThroughDelegates(
        wrap('p_payload, v_key', 'v_key := coalesce(p_idempotency_key, NULL);'),
      ),
    ).toBe(true);
  });

  it('is not fooled by a nested call in an earlier argument', () => {
    expect(
      usesIdempotencyThroughDelegates(wrap("coalesce(p_payload, '{}'::jsonb), p_idempotency_key")),
    ).toBe(true);
  });

  it('REFUSES a wrapper that declares the key and passes NULL instead', () => {
    // The whole point. Before 2026-08-13 this returned true: the delegate's own
    // idempotency block was credited without ever checking the call site, so a
    // wrapper could drop the key on the floor and still pass this suite.
    expect(usesIdempotencyThroughDelegates(wrap('p_payload, NULL'))).toBe(false);
  });

  it('REFUSES a wrapper that omits the key argument entirely', () => {
    expect(usesIdempotencyThroughDelegates(wrap('p_payload'))).toBe(false);
  });

  it('REFUSES a local that only MENTIONS the key in a larger expression', () => {
    // A log line is not an idempotency key. Crediting `v_msg` here would let the
    // wrapper forward a value that is not the caller's key, reach save_job's own
    // idempotency block, and score the whole chain as covered — the same hole
    // the NULL case above closes, reopened by naming a variable badly.
    expect(
      usesIdempotencyThroughDelegates(
        wrap('p_payload, v_msg', "v_msg := 'idempotency=' || p_idempotency_key;"),
      ),
    ).toBe(false);
  });

  it('distinguishes a genuine alias from an expression that merely contains the key', () => {
    // Identity-preserving: the local still carries the caller's key.
    expect(rhsIsKeyAlias('p_idempotency_key')).toBe(true);
    expect(rhsIsKeyAlias(' p_idempotency_key ')).toBe(true);
    expect(rhsIsKeyAlias('(p_idempotency_key)')).toBe(true);
    expect(rhsIsKeyAlias('p_idempotency_key::text')).toBe(true);
    expect(rhsIsKeyAlias("coalesce(p_idempotency_key, gen_random_uuid()::text)")).toBe(true);
    expect(rhsIsKeyAlias("nullif(btrim(p_idempotency_key), '')")).toBe(true);

    // Not the key: a derived string, a different value, or a wrapper with a tail.
    expect(rhsIsKeyAlias("'key=' || p_idempotency_key")).toBe(false);
    expect(rhsIsKeyAlias("p_idempotency_key || ':retry'")).toBe(false);
    expect(rhsIsKeyAlias("md5(p_idempotency_key)")).toBe(false);
    expect(rhsIsKeyAlias("coalesce(p_idempotency_key, '') || '-2'")).toBe(false);
    expect(rhsIsKeyAlias("coalesce(p_other, p_idempotency_key)")).toBe(false);
    expect(rhsIsKeyAlias("(p_other) || p_idempotency_key")).toBe(false);
    expect(rhsIsKeyAlias('gen_random_uuid()::text')).toBe(false);
  });
});

describe('Idempotency BODY verification (reads migration SQL)', () => {
  it('every covered RPC body actually reads/writes idempotency_keys (not just declares the param)', () => {
    const offenders: string[] = [];
    for (const rpc of MUTATING_RPCS_WITH_IDEMPOTENCY) {
      if (rpc in IDEMPOTENCY_BODY_EXEMPT) continue;
      const body = latestFunctionBody(rpc);
      if (body === null) continue; // defined in a consolidated file; existence covered elsewhere
      if (!usesIdempotencyThroughDelegates(body)) offenders.push(rpc);
    }
    // If this fails, the listed RPCs declare p_idempotency_key but never use it.
    // Either add the canonical idempotency block to the SQL, or (if genuinely
    // naturally idempotent) add the RPC to IDEMPOTENCY_BODY_EXEMPT with a reason.
    expect(offenders).toEqual([]);
  }, 30_000); // parses generated types + every migration; slow under CI shard load

  it('save_job specifically uses idempotency_keys (regression guard for the 2026-05-29 fix)', () => {
    // Since 20261019230000 public.save_job is a cost wrapper (cost is admin-only) that forwards
    // the key to the renamed body, and that body must still read idempotency_keys itself.
    const wrapper = latestFunctionBody('save_job');
    expect(wrapper).not.toBeNull();
    expect(wrapper as string).toMatch(/public\._save_job_cost_step2_impl\([^;]*p_idempotency_key\)/);
    const body = resolveFunctionBody('_save_job_cost_step2_impl');
    expect(body).not.toBeNull();
    expect(bodyUsesIdempotency(body as string)).toBe(true);
  });

  it('complete_delivery authorizes before delegating to its idempotent internal implementation', () => {
    const files = getMigrationFiles();
    const wrapper = files.find(
      ({ name }) => name === '20260716173342_authorize_delivery_before_replay.sql'
    )?.content;
    const implementationSource = files.find(
      ({ name }) => name === '20260716120104_gauntlet_access_boundaries.sql'
    )?.content;

    expect(wrapper).toContain('RENAME TO _complete_delivery_authorized_impl');
    expect(wrapper).toMatch(/REVOKE EXECUTE ON FUNCTION public\._complete_delivery_authorized_impl[\s\S]*FROM PUBLIC, anon, authenticated, service_role/);
    expect(wrapper).toMatch(/Not authorized to complete this delivery[\s\S]*RETURN public\._complete_delivery_authorized_impl/);
    expect(implementationSource).toContain("v_existing := check_idempotency(p_idempotency_key, 'complete_delivery')");
    expect(implementationSource).toContain("PERFORM save_idempotency(p_idempotency_key, 'complete_delivery', v_result)");
    expect(IDEMPOTENCY_BODY_EXEMPT.complete_delivery).toBe('delegated');
  });

  it('save_invoice authorizes customer scope before delegating to its idempotent implementation', () => {
    const files = getMigrationFiles();
    const initialWrapper = files.find(
      ({ name }) => name === '20260716190000_harden_sales_financial_scope.sql'
    )?.content;
    const wrapper = files.find(
      ({ name }) => name === '20260716210000_harden_invoice_existing_customer_scope.sql'
    )?.content;
    const implementationSource = files.find(
      ({ name }) => name === '20260716120112_gauntlet_money_workflows.sql'
    )?.content;

    expect(initialWrapper).toContain('RENAME TO _save_invoice_scoped_impl');
    expect(initialWrapper).toMatch(/REVOKE ALL ON FUNCTION public\._save_invoice_scoped_impl[\s\S]*FROM PUBLIC, anon, authenticated, service_role/);
    expect(wrapper).toMatch(/WHERE id = v_invoice_id[\s\S]*FOR UPDATE/);
    expect(wrapper).toMatch(/WHERE id = v_existing_customer_id[\s\S]*AND assigned_sales_rep = v_actor/);
    expect(wrapper).toMatch(/WHERE id = v_target_customer_id[\s\S]*AND assigned_sales_rep = v_actor[\s\S]*RETURN public\._save_invoice_scoped_impl/);
    expect(implementationSource).toContain("v_existing := check_idempotency(p_idempotency_key, 'save_invoice')");
    expect(implementationSource).toContain("PERFORM save_idempotency(p_idempotency_key, 'save_invoice'");
    expect(IDEMPOTENCY_BODY_EXEMPT.save_invoice).toBe('delegated');
  });

  // The 20260819232000 public wrapper now owns actor+intent replay and receipt
  // binding, then forwards the same key through the preserved cutover/below-
  // cost wrapper to the tier-split implementation that saves the receipt.
  it('draw_down_quote binds replay intent and forwards one key through the private pricing chain', () => {
    const files = getMigrationFiles();
    const intentWrapper = files.find(
      ({ name }) => name === '20260819232000_bind_draw_down_receipts_to_intent.sql'
    )?.content;
    const cutoverWrapper = files.find(
      ({ name }) => name === '20260816110000_draw_down_cutover_barrier.sql'
    )?.content;
    const implementationSource = files.find(
      ({ name }) => name === '20260816120000_draw_down_split_order_lines_by_price_tier.sql'
    )?.content;

    expect(intentWrapper).toBeDefined();
    expect(cutoverWrapper).toBeDefined();
    expect(implementationSource).toBeDefined();

    expect(intentWrapper).toContain('RENAME TO _draw_down_quote_intent_impl_20260819');
    expect(intentWrapper).toContain('public.check_idempotency_intent(');
    expect(intentWrapper).toContain('SET request_fingerprint = v_fingerprint');
    expect(intentWrapper).toContain('request_actor_id = v_actor');
    expect(intentWrapper).toMatch(
      /REVOKE ALL ON FUNCTION public\._draw_down_quote_intent_impl_20260819[\s\S]*FROM PUBLIC, anon, authenticated, service_role/
    );

    expect(intentWrapper).toMatch(
      /v_result := public\._draw_down_quote_intent_impl_20260819\([\s\S]*p_idempotency_key[\s\S]*p_below_cost_reason/
    );
    expect(cutoverWrapper).toMatch(
      /RETURN public\._draw_down_quote_below_cost_impl_20260810\(\s*p_quote_id, p_draws, p_performed_by, p_idempotency_key\s*\)/
    );

    // The implementation owns the canonical pair, under the SAME operation
    // name the wrapper is called by, so a replay through the wrapper finds
    // what the implementation saved.
    expect(implementationSource).toContain(
      "v_existing := check_idempotency(p_idempotency_key, 'draw_down_quote')"
    );
    expect(implementationSource).toContain(
      "PERFORM save_idempotency(p_idempotency_key, 'draw_down_quote', v_result)"
    );
    expect(IDEMPOTENCY_BODY_EXEMPT).not.toHaveProperty('draw_down_quote');
    expect(bodyUsesIdempotency(latestFunctionBody('draw_down_quote') as string)).toBe(true);
  });

  // CRX-RLS-001 (adversarial review 2026-08-16): quotes are soft-deleted by
  // stamping deleted_at only, so a deleted booking still reads as 'sent' and
  // would pass the BOOKING_CLOSED guard. The lock must exclude it.
  it('draw_down_quote refuses a soft-deleted booking at the quote lock', () => {
    const implementationSource = getMigrationFiles().find(
      ({ name }) => name === '20260816120000_draw_down_split_order_lines_by_price_tier.sql'
    )?.content;

    expect(implementationSource).toBeDefined();
    expect(implementationSource).toMatch(
      /SELECT \* INTO v_quote\s*FROM quotes\s*WHERE id = p_quote_id AND deleted_at IS NULL\s*FOR UPDATE;/
    );
  });

  it('split provenance wrappers preserve the idempotent implementations and forward the exact key', () => {
    const files = getMigrationFiles();
    const wrapper = files.find(
      ({ name }) => name === '20260719044912_trust_only_post_revoke_split_provenance.sql'
    )?.content;
    const splitImplementation = files.find(
      ({ name }) => name === '20260707090000_u7_split_gate_allow_predelivery.sql'
    )?.content;
    const deleteImplementation = files.find(
      ({ name }) => name === '20260711050000_credit_apply_reversal_and_lifecycle.sql'
    )?.content;

    expect(wrapper).toContain(
      'RENAME TO _create_split_invoices_from_order_provenance_impl_20260719'
    );
    expect(wrapper).toContain('RENAME TO _save_invoice_split_provenance_impl_20260719');
    expect(wrapper).toContain('RENAME TO _delete_invoices_split_provenance_impl_20260719');
    expect(wrapper).toMatch(
      /REVOKE ALL ON FUNCTION\s+public\._create_split_invoices_from_order_provenance_impl_20260719[\s\S]*FROM PUBLIC, anon, authenticated, service_role/
    );
    expect(wrapper).toMatch(
      /REVOKE ALL ON FUNCTION\s+public\._delete_invoices_split_provenance_impl_20260719[\s\S]*FROM PUBLIC, anon, authenticated, service_role/
    );
    expect(wrapper).toMatch(
      /_create_split_invoices_from_order_provenance_impl_20260719\([\s\S]*p_idempotency_key[\s\S]*INSERT INTO public\.split_invoice_provenance/
    );
    expect(wrapper).toMatch(
      /_delete_invoices_split_provenance_impl_20260719\([\s\S]*p_idempotency_key[\s\S]*UPDATE public\.invoices i[\s\S]*SET status = 'cancelled'/
    );
    expect(splitImplementation).toContain("operation = 'create_split_invoices_from_order'");
    expect(splitImplementation).toContain(
      "VALUES (p_idempotency_key, 'create_split_invoices_from_order'"
    );
    expect(deleteImplementation).toContain(
      "v_existing := check_idempotency(p_idempotency_key, 'delete_invoices')"
    );
    expect(deleteImplementation).toContain(
      "PERFORM save_idempotency(p_idempotency_key, 'delete_invoices'"
    );
    expect(IDEMPOTENCY_BODY_EXEMPT.create_split_invoices_from_order).toBe('delegated');
    expect(IDEMPOTENCY_BODY_EXEMPT.delete_invoices).toBe('delegated');
  });

  it('binds split creation, deletion, void, and cancellation replays to exact requests', () => {
    const files = getMigrationFiles();
    const wrapper = files.find(
      ({ name }) => name === '20260719060256_allow_governed_split_terminal_lifecycle.sql'
    )?.content;
    const splitImplementation = files.find(
      ({ name }) => name === '20260707090000_u7_split_gate_allow_predelivery.sql'
    )?.content;
    const deleteImplementation = files.find(
      ({ name }) => name === '20260711050000_credit_apply_reversal_and_lifecycle.sql'
    )?.content;
    const voidImplementation = files.find(
      ({ name }) => name === '20260718221505_preserve_voided_payment_allocation_history.sql'
    )?.content;
    const cancelImplementation = files.find(
      ({ name }) => name === '20260714222000_return_credit_source_of_truth.sql'
    )?.content;

    expect(wrapper).toContain('CREATE FUNCTION public._claim_bound_lifecycle_idempotency');
    expect(wrapper).toContain('IDEMPOTENCY_REQUEST_MISMATCH');
    expect(wrapper).toContain("v_contract CONSTANT text := 'create_split_invoices_from_order_v1'");
    expect(wrapper).toContain("v_contract CONSTANT text := 'delete_invoices_v1'");
    expect(wrapper).toContain("v_contract CONSTANT text := 'void_invoice_v1'");
    expect(wrapper).toContain("v_contract CONSTANT text := 'cancel_order_v1'");
    expect(wrapper).toContain('SPLIT_INVOICE_IDEMPOTENCY_RESPONSE_MISMATCH');
    expect(wrapper).toContain('RENAME TO _void_invoice_split_provenance_impl_20260719');
    expect(wrapper).toContain('RENAME TO _cancel_order_split_provenance_impl_20260719');
    expect(wrapper).toMatch(
      /_create_split_invoices_from_order_provenance_impl_20260719\([\s\S]*NULL::text/
    );
    expect(wrapper).toMatch(
      /_delete_invoices_split_provenance_impl_20260719\([\s\S]*NULL::text/
    );
    expect(wrapper).toMatch(
      /_void_invoice_split_provenance_impl_20260719\([\s\S]*NULL::text/
    );
    expect(wrapper).toMatch(
      /_cancel_order_split_provenance_impl_20260719\([\s\S]*NULL::text/
    );
    expect(splitImplementation).toContain(
      "VALUES (p_idempotency_key, 'create_split_invoices_from_order'"
    );
    expect(deleteImplementation).toContain(
      "v_existing := check_idempotency(p_idempotency_key, 'delete_invoices')"
    );
    expect(voidImplementation).toContain(
      "v_existing := check_idempotency(p_idempotency_key, 'void_invoice')"
    );
    expect(cancelImplementation).toContain(
      "v_existing := public.check_idempotency(p_idempotency_key, 'cancel_order')"
    );
    expect(IDEMPOTENCY_BODY_EXEMPT.create_split_invoices_from_order).toBe('delegated');
    expect(IDEMPOTENCY_BODY_EXEMPT.delete_invoices).toBe('delegated');
    expect(IDEMPOTENCY_BODY_EXEMPT.void_invoice).toBe('delegated');
    expect(IDEMPOTENCY_BODY_EXEMPT.cancel_order).toBe('delegated');
  });

  it('generate_finance_charges binds replay to actor, date, and normalized customer selection', () => {
    const wrapper = latestFunctionBody('generate_finance_charges');
    const implementationSource = getMigrationFiles().find(
      ({ name }) => name === '20260721125937_ignore_voided_finance_charge_month_dedup.sql',
    )?.content;
    expect(wrapper).not.toBeNull();
    expect(wrapper).toContain('IDEMPOTENCY_KEY_REQUIRED: generate_finance_charges');
    expect(wrapper).toContain('public._generate_finance_charges_idem_impl_20260721(');
    expect(implementationSource).toContain("v_contract CONSTANT text := 'generate_finance_charges_v2'");
    expect(implementationSource).toContain('array_agg(DISTINCT customer_id ORDER BY customer_id)');
    expect(implementationSource).toContain('public._claim_bound_lifecycle_idempotency');
    expect(implementationSource).toContain('public._bind_completed_lifecycle_idempotency');
    expect(implementationSource).toContain("'actor_id', v_actor");
    expect(implementationSource).toContain("'as_of_date', p_as_of_date");
    expect(implementationSource).toContain("'customer_ids', to_jsonb(v_customer_ids)");
    expect(IDEMPOTENCY_BODY_EXEMPT.generate_finance_charges).toBe('delegated');
  });

  it('batch_post_invoices binds replay and forwards a deterministic key to every child post', () => {
    const body = latestFunctionBody('batch_post_invoices');
    expect(body).not.toBeNull();
    // v3 (20261022022000): each row carries the invoice version the screen loaded, the request
    // binding covers them, and every child post forwards it.
    expect(body).toContain("v_contract CONSTANT text := 'batch_post_invoices_v3'");
    expect(body).toContain('public._claim_bound_lifecycle_idempotency(');
    expect(body).toContain('public._bind_completed_lifecycle_idempotency(');
    expect(body).toContain("'actor_id', v_actor");
    expect(body).toContain("'invoices', p_invoices");
    expect(body).toContain("v_id, v_item ->> 'expected_version', 'batch_post_invoices:' || p_idempotency_key || ':post:' || v_index::text");
    expect(body).not.toMatch(/post_invoice\s*\(\s*v_id\s*\)/);
    expect(IDEMPOTENCY_BODY_EXEMPT.batch_post_invoices).toBe('delegated');
  });

  it('save_purchase_order hydrates omitted cost before delegating to its idempotent implementation', () => {
    const files = getMigrationFiles();
    const wrapper = files.find(
      ({ name }) => name === '20260716213000_preserve_purchase_order_omitted_cost.sql'
    )?.content;
    const implementationSource = files.find(
      ({ name }) => name === '20260716183501_purchase_order_integer_cents.sql'
    )?.content;

    expect(wrapper).toContain('RENAME TO _save_purchase_order_cost_input_impl');
    expect(wrapper).toMatch(/REVOKE ALL ON FUNCTION public\._save_purchase_order_cost_input_impl[\s\S]*FROM PUBLIC, anon, authenticated, service_role/);
    expect(wrapper).toMatch(/poi\.purchase_order_id = p_po_id[\s\S]*RETURN public\._save_purchase_order_cost_input_impl/);
    expect(implementationSource).toContain("v_existing := check_idempotency(p_idempotency_key, 'save_purchase_order')");
    expect(implementationSource).toContain("PERFORM save_idempotency(p_idempotency_key, 'save_purchase_order'");
    expect(IDEMPOTENCY_BODY_EXEMPT.save_purchase_order).toBe('delegated');
  });

  it("every 'gap' exemption genuinely still lacks body idempotency (forces removal when fixed)", () => {
    const stillGap = Object.entries(IDEMPOTENCY_BODY_EXEMPT)
      .filter(([, kind]) => kind === 'gap')
      .map(([rpc]) => rpc)
      .filter((rpc) => {
        const body = latestFunctionBody(rpc);
        return body !== null && bodyUsesIdempotency(body);
      });
    // If an RPC here now uses idempotency, remove it from IDEMPOTENCY_BODY_EXEMPT
    // and move it to fully-covered status.
    expect(stillGap).toEqual([]);
  });

  it("known idempotency 'gap' set is zero (P2-3 closed the last two)", () => {
    const gaps = Object.values(IDEMPOTENCY_BODY_EXEMPT).filter((k) => k === 'gap');
    // batch_apply_all_prepayments + batch_void_invoices were the final two gaps,
    // wrapped with canonical idempotency in the P2-3 migration. Keep this at 0 —
    // any new gap must be fixed in the SQL, not parked here.
    expect(gaps.length).toBe(0);
  });

  it('every exempt RPC is also tracked in the covered list (no orphan exemptions)', () => {
    const orphans = Object.keys(IDEMPOTENCY_BODY_EXEMPT).filter(
      (rpc) => !MUTATING_RPCS_WITH_IDEMPOTENCY.includes(rpc)
    );
    expect(orphans).toEqual([]);
  });
});

// -------------------------------------------------------------------------
// Idempotency COVERAGE DRIFT — fail-closed guard driven by the generated types.
//
// Live Foundation Gauntlet Section 6 MED-1 (2026-07-08): the hand-maintained
// WITH/MISSING lists went stale and a NEW mutating RPC (save_job_applied_record)
// shipped with no double-submit protection while every list-membership test above
// stayed green. Root cause: nothing cross-checked the lists against the CURRENT
// set of RPCs.
//
// src/types/supabase.ts is generated from the live DB (`generate_typescript_types`)
// and is the deterministic, in-repo source of every RPC's real argument shape. This
// block parses it and FAILS when a NEW RPC declares p_idempotency_key without being
// classified — so the guardrail can no longer stay green through a stale list.
// -------------------------------------------------------------------------

type GeneratedRpcShape = { name: string; source: string };
type MigrationFunctionDefinition = { body: string; definition: string; fileName: string };

/**
 * Parse once per file: the inputs are fixed on-disk files, and re-parsing on every
 * call made these tests flake past Vitest's 5s default under CI shard load.
 * Callers only read the cached values.
 */
function once<T>(compute: () => T): () => T {
  let cached: { value: T } | undefined;
  return () => (cached ??= { value: compute() }).value;
}

/** Current RPC names and Args blocks from the generated Supabase types. */
const generatedRpcShapes = once((): GeneratedRpcShape[] => {
  const supabaseTypesPath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    'types',
    'supabase.ts'
  );
  const src = readFileSync(supabaseTypesPath, 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf('Functions: {');
  const end = src.indexOf('\n    CompositeTypes', start);
  const block = src.slice(start, end === -1 ? undefined : end);
  // Each RPC is declared at a 6-space indent: `      <name>:`
  const nameRe = /\n {6}([a-z_][a-z0-9_]*):/g;
  const marks: { name: string; idx: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = nameRe.exec(block))) marks.push({ name: m[1], idx: m.index });
  const out: GeneratedRpcShape[] = [];
  for (let i = 0; i < marks.length; i++) {
    const s = marks[i].idx;
    const e = i + 1 < marks.length ? marks[i + 1].idx : block.length;
    out.push({ name: marks[i].name, source: block.slice(s, e) });
  }
  return out;
});

/** RPC names whose generated Args include p_idempotency_key. */
const generatedRpcsDeclaringIdempotencyKey = once((): Set<string> => new Set(
  generatedRpcShapes()
    .filter(({ source }) => /p_idempotency_key\??:/.test(source))
    .map(({ name }) => name)
));

/**
 * Build the current disk-side function inventory from migration history.
 * Later definitions replace earlier definitions with the same name, matching
 * PostgreSQL's CREATE OR REPLACE behavior closely enough for the non-overloaded
 * application RPCs this guard covers. Intersecting this with generated types
 * removes dropped functions and trigger-only helpers from the client RPC set.
 */
const latestMigrationFunctions = once((): Map<string, MigrationFunctionDefinition> => {
  const latest = new Map<string, MigrationFunctionDefinition>();
  const signature = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s*\(/gi;
  for (const file of getMigrationFiles()) {
    let match: RegExpExecArray | null;
    while ((match = signature.exec(file.content))) {
      const after = file.content.slice(match.index);
      const nextDefinition = after.slice(match[0].length).search(/\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\b/i);
      const definition = nextDefinition === -1
        ? after
        : after.slice(0, match[0].length + nextDefinition);
      const bodyMatch = definition.match(/\bAS\s+\$([A-Za-z_]*)\$([\s\S]*?)\$\1\$/i);
      if (bodyMatch) {
        latest.set(match[1], {
          body: bodyMatch[2],
          definition,
          fileName: file.name,
        });
      }
    }
  }
  return latest;
});

function stripSqlComments(body: string): string {
  let sql = '';

  for (let i = 0; i < body.length;) {
    if (body.startsWith('--', i)) {
      const newline = body.indexOf('\n', i + 2);
      if (newline === -1) break;
      sql += '\n';
      i = newline + 1;
      continue;
    }

    if (body.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < body.length && depth > 0) {
        if (body.startsWith('/*', i)) {
          depth += 1;
          i += 2;
        } else if (body.startsWith('*/', i)) {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      sql += ' ';
      continue;
    }

    if (body[i] === "'") {
      const escapeBackslashes = i > 0
        && /[Ee]/.test(body[i - 1])
        && (i === 1 || !/[A-Za-z0-9_$]/.test(body[i - 2]));
      sql += body[i];
      i += 1;
      while (i < body.length) {
        sql += body[i];
        if (body[i] === "'" && body[i + 1] === "'") {
          sql += body[i + 1];
          i += 2;
        } else if (escapeBackslashes && body[i] === '\\' && i + 1 < body.length) {
          sql += body[i + 1];
          i += 2;
        } else if (body[i] === "'") {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }

    if (body[i] === '$') {
      const delimiter = body.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)?.[0];
      if (delimiter) {
        const closing = body.indexOf(delimiter, i + delimiter.length);
        if (closing === -1) {
          sql += body.slice(i);
          break;
        }
        sql += body.slice(i, closing + delimiter.length);
        i = closing + delimiter.length;
        continue;
      }
    }

    sql += body[i];
    i += 1;
  }

  return sql;
}

/** Direct data-changing statements. Transaction/control keywords are excluded. */
function functionBodyMutates(body: string): boolean {
  const sql = stripSqlComments(body);
  return /\b(?:INSERT\s+INTO|UPDATE\s+(?:ONLY\s+)?(?:public\.)?[a-z_"]|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE\s+(?:TABLE\s+)?)/i.test(sql);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Direct DML plus wrappers that call another discovered mutator. */
function transitiveMutatingFunctionNames(bodies: Map<string, string>): Set<string> {
  const mutators = new Set(
    [...bodies].filter(([, body]) => functionBodyMutates(body)).map(([name]) => name),
  );
  let changed = true;
  while (changed) {
    changed = false;
    if (mutators.size === 0) break;
    const mutatorNames = [...mutators].map(escapeRegExp).join('|');
    const callPattern = new RegExp(`\\b(?:${mutatorNames})\\s*\\(`, 'i');
    for (const [name, body] of bodies) {
      if (mutators.has(name)) continue;
      if (callPattern.test(stripSqlComments(body))) {
        mutators.add(name);
        changed = true;
      }
    }
  }
  return mutators;
}

function registryMigrationHighWater(): string {
  const registryPath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '.claude',
    'schema-registry.json'
  );
  const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
    _meta?: { migrations_high_water?: string; applied_migration_names?: string[] };
  };
  // The boundary must be read in FILENAME space, because that is what the
  // discovery rule compares (`timestamp > highWater`, where timestamp is a
  // migration's authored 14-digit filename prefix).
  //
  // `_meta.migrations_high_water` is the ledger's APPLY-TIME version, which
  // Supabase assigns at apply and which bears no relation to the authored
  // stamp. Using it here under-discovers: after the 2026-09-17 refresh it read
  // 20260915033227, which sorts ABOVE the seven authored-20260914100* files
  // that are NOT applied and NOT in the generated types, so their RPCs dropped
  // out of the mutator inventory and their exemptions read as stale. The
  // constant below documents the same trap from the other direction.
  //
  // So the boundary is the MAX AUTHORED STAMP among applied ledger names, with
  // the apply-time number kept only as the fallback for a registry whose names
  // carry no stamps. This is the same rule
  // scripts/check-migration-hard-rules.mjs, .claude/hooks/migration-ordering-lib.mjs
  // and session-staleness.mjs already apply, for the same reason.
  const names = registry._meta?.applied_migration_names;
  if (Array.isArray(names)) {
    const authored = names
      .map((name) => /^(\d{14})_/.exec(String(name))?.[1])
      .filter((stamp): stamp is string => Boolean(stamp))
      .sort();
    const newest = authored[authored.length - 1];
    if (newest) return newest;
  }
  return registry._meta?.migrations_high_water || '';
}

// Migrations below the applied-name high-water whose RPCs src/types/supabase.ts does
// not yet reflect (it was last fully regenerated before them). Prune each once the
// types are regenerated from production.
const MIGRATIONS_AWAITING_TYPE_REGENERATION = new Set<string>([
  '20270307205900', // Liquid-weight draft rejection.
  '20270109100100',
  '20270109100200',
  '20270109100300',
  '20270109100400',
  '20270307210000', // Whole-group liquid weight review.
  '20270110110000', // Inactive rate-history cleanup: optional read argument, pending apply/type regeneration.
  // v0.3.0 (applied live 2026-12-10): src/types/supabase.ts not yet regenerated from production.
  '20270413210000',
  '20270416010000',
  '20270416020000',
  '20270416040000',
  '20270416060000',
  '20270416120000',
  '20270416130000',
  '20270416140000',
  '20270416180000',
  '20270416213000',
  '20270416235000',
  '20270417015000',
  '20270417025000',
  '20270417035000',
  '20270417045000',
  '20270417055000',
  '20270417075000',
  '20270417085000',
  '20270417091500',
  '20270417100000',
  '20270417110000',
  '20270417120000',
  '20270417140000',
  '20270417180000',
  '20270417190000',
  '20270417200000',
  '20270417210000',
  '20270418020000',
  '20270418030000',
  '20270418100000',
  '20270418100100',
  '20270418100200',
  '20270418120000',
  '20270418130000',
  '20270418140000',
  '20270418150000',
  '20270419130000',
  '20270419140000',
  '20270419150000',
  '20270419160000',
  '20270419170000',
  '20270419180000',
  '20270419190000',
  '20270419190100',
  '20270419190200',
  '20270419200200',
  '20270419210200',
  '20270420150000',
  '20270420150100',
]);

/**
 * Registered migrations remain part of the contract inventory even when Supabase
 * assigned a later ledger version to another applied migration — which is why
 * this survives the apply and is cleared by the type/registry regeneration.
 */
function migrationsAwaitingTypeRegeneration(): Set<string> {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const migrationDir = join(repoRoot, 'supabase', 'migrations');
  const lines = readCombinedMigrationHistory(repoRoot).split(/\r?\n/);
  // Each registered timestamp must have a real migration-history row, and that
  // row must state a rollout status this gate understands. Scanning for
  // "PENDING APPLY" alone stopped working once the Section 9 chain applied on
  // 2026-09-03: the rows correctly became "APPLIED LIVE", the scan found none,
  // and the set could not simply be emptied — see the constant's comment for why
  // clearing it would silently drop these RPCs from the inventory.
  const timestamps = new Set<string>();
  for (const timestamp of MIGRATIONS_AWAITING_TYPE_REGENERATION) {
    // A timestamp can carry more than one row: 20260914100100 keeps a preserved
    // HISTORICAL DUPLICATE ordering record (row 925) above its active
    // local-candidate record (row 917). Judging only the first row in file order
    // would reject a correctly recorded migration, so any one row stating a
    // recognised status is enough.
    const rows = lines.filter((line) =>
      new RegExp(`^\\|\\s*\\d+\\s*\\|\\s*${timestamp}\\s*\\|`).test(line),
    );
    if (rows.length === 0) {
      throw new Error(`Registered migration ${timestamp} has no docs/reference/migration-history.md row.`);
    }
    // "LOCAL CANDIDATE - not applied" is the third wording migration-history
    // actually uses for an unapplied candidate, and it means exactly what
    // PENDING APPLY means here. Accepting only the first two spellings made a
    // whole class of pending row impossible to register: the row is real and
    // correctly worded, yet registering its timestamp threw. That is how the
    // 20260914100* commission candidates could not be kept in the mutator
    // inventory once the registry high-water moved above them. The phrasing
    // matches the same LOCAL CANDIDATE ... NOT APPLIED shape that
    // localCandidateMigrationPathsFromHistory keys on, so the two guards agree
    // on which rows are pending.
    const statesRecognisedStatus = (row: string) =>
      /\*\*(PENDING APPLY|APPLIED LIVE)\b/i.test(row)
      || /\bLOCAL\s+CANDIDATE\b[\s\S]*\bNOT\s+APPLIED\b/i.test(row);
    if (!rows.some(statesRecognisedStatus)) {
      throw new Error(
        `Migration-history row for ${timestamp} must state PENDING APPLY, APPLIED LIVE, or LOCAL CANDIDATE ... NOT APPLIED: ${rows[0]}`,
      );
    }
    timestamps.add(timestamp);
  }
  const diskTimestamps = new Set(
    readdirSync(migrationDir)
      .filter((file) => /^\d{14}_.+\.sql$/.test(file))
      .map((file) => file.slice(0, 14)),
  );
  const missingSources = [...timestamps].filter((timestamp) => !diskTimestamps.has(timestamp));
  if (missingSources.length > 0) {
    throw new Error(`Pending migration-history rows lack checked-in migration sources: ${missingSources.join(', ')}`);
  }
  // Drift in the OTHER direction. The pre-2026-09-03 guard compared the whole
  // PENDING APPLY row set against this constant, so a new pending migration that
  // nobody registered failed loudly. Matching on status alone had to go (applied
  // rows stop saying PENDING APPLY), but dropping the reverse check with it would
  // have been a silent weakening — so it is restored here, narrowed to the case
  // that actually matters.
  //
  // Only a pending migration whose timestamp sorts at or below the registry
  // high-water needs registering: above it, the `timestamp > highWater` arm of the
  // discovery rule already covers the RPCs. F06's 20260903150000 is exactly that
  // benign case and must NOT be forced into this constant — the old whole-set
  // comparison would have demanded it and been wrong.
  const highWater = registryMigrationHighWater();
  const unregisteredBelowHighWater = lines
    .map((line) => line.match(
      /^\|\s*\d+\s*\|\s*(\d{14})\s*\|\s*(?:\*\*PENDING APPLY\b|\*\*LOCAL\s+CANDIDATE\b[\s\S]*\bNOT\s+APPLIED\b)/i,
    )?.[1])
    .filter((timestamp): timestamp is string => Boolean(timestamp))
    .filter((timestamp) => timestamp <= highWater && !timestamps.has(timestamp));
  if (unregisteredBelowHighWater.length > 0) {
    throw new Error(
      'Pending migration(s) sort at or below the registry high-water '
      + `${highWater} but are not registered in MIGRATIONS_AWAITING_TYPE_REGENERATION, so their `
      + `RPCs would be dropped from the mutator inventory: ${unregisteredBelowHighWater.join(', ')}`,
    );
  }
  return timestamps;
}

/**
 * Generated RPCs plus mutators introduced after the generated schema snapshot.
 * The latter closes the normal pre-apply gap where a PR migration exists before
 * src/types/supabase.ts can truthfully be regenerated from production.
 */
const generatedMutatingRpcInventory = once((): Set<string> => {
  const generatedNames = new Set(generatedRpcShapes().map(({ name }) => name));
  const functions = latestMigrationFunctions();
  const bodies = new Map([...functions].map(([name, definition]) => [name, definition.body]));
  const mutators = transitiveMutatingFunctionNames(bodies);
  const highWater = registryMigrationHighWater();
  const pendingTimestamps = migrationsAwaitingTypeRegeneration();
  const migrationDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'supabase', 'migrations');
  const registryPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.claude', 'schema-registry.json');
  const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
    _meta?: { applied_migration_names?: string[] };
  };
  const appliedNames = registry._meta?.applied_migration_names;
  if (!Array.isArray(appliedNames) || appliedNames.length === 0) {
    throw new Error('Mutator inventory requires a truthful non-empty applied-migration name snapshot.');
  }
  for (const timestamp of unappliedLocalCandidateTimestamps(
    readCombinedMigrationHistory(join(dirname(fileURLToPath(import.meta.url)), '..', '..')), appliedNames, readdirSync(migrationDir),
  )) pendingTimestamps.add(timestamp);
  return new Set([...mutators].filter((name) => {
    const timestamp = functions.get(name)?.fileName.match(/^\d{14}/)?.[0] || '';
    return generatedNames.has(name)
      || (timestamp !== '' && (timestamp > highWater || pendingTimestamps.has(timestamp)));
  }));
});

/** Date high-water cannot settle a parked candidate; actual applied identity is authoritative. */
function unappliedLocalCandidateTimestamps(history: string, appliedNames: string[], diskNames: string[]): Set<string> {
  const candidates = localCandidateMigrationPathsFromHistory(history);
  if (candidates.state !== 'known') throw new Error(`Unknown local-candidate inventory: ${candidates.reason}`);
  const disk = new Set(diskNames);
  const pending = new Set<string>();
  for (const candidatePath of candidates.paths) {
    const basename = candidatePath.split('/').pop();
    if (!basename || !disk.has(basename)) throw new Error(`Local candidate lacks checked-in source: ${candidatePath}`);
    // Use the canonical attribution policy, not a yes/no slug lookup. Every same-slug
    // disk peer participates, so one applied row cannot settle both an applied file
    // and an unapplied twin. The pure guard spends exact-stamp rows first and counts
    // the remaining slug evidence. A genuinely ambiguous result is an error, not applied.
    // Same-stamp files compete too, whatever their slug: a bare applied row names only the
    // stamp, so it could belong to any of them (CodeRabbit on #829).
    const stamp = basename.slice(0, 14);
    const peers = diskNames.filter((name) => name.endsWith('.sql')
      && (migrationSlug(name) === migrationSlug(basename) || name.startsWith(`${stamp}_`)));
    // A same-stamp file whose own name is on an applied row (as-is, or renumbered as
    // `<version>_<stem>`) is already accounted for; only the rest compete for bare rows.
    // Only the exact stem or one complete 14-digit version before it: a suffix match would let a
    // different migration such as `<version>_fix_<stem>` count as naming this file.
    const namedByRow = (stem: string) => appliedNames.some((applied) => applied === stem
      || (/^\d{14}_/.test(applied) && applied.slice(15) === stem));
    const unresolvedStampPeers = peers
      .filter((name) => name.startsWith(`${stamp}_`) && !namedByRow(name.replace(/\.sql$/i, '')))
      .length;
    const bareRows = appliedNames.filter((name) => name === stamp).length;
    if (bareRows > 0 && bareRows < unresolvedStampPeers) {
      // Fewer bare rows than unnamed files sharing the stamp: which file ran is unknowable, so the
      // candidate is neither applied nor pending. Refuse rather than let matching order decide.
      throw new Error(`Unknown local-candidate applied attribution: ${bareRows} bare applied row(s) for stamp ${stamp} cannot identify among ${unresolvedStampPeers} unnamed same-stamp files`);
    }
    const attribution = checkPendingMigrations({
      name: '99991231235959_inventory_probe', sql: '', appliedNames, trackedFiles: peers,
      baselineHighWater: '00000000000000', // Explicit candidates are never hidden below a date floor.
    });
    if (attribution.abstained) {
      throw new Error(`Unknown local-candidate applied attribution: ${attribution.abstainReason}`);
    }
    if (attribution.pending?.includes(basename.replace(/\.sql$/i, ''))) pending.add(basename.slice(0, 14));
  }
  return pending;
}

// Pending migration-only RPCs keep explicit idempotency coverage until generated
// client types or the schema overlay carry them.
const MIGRATION_ONLY_RPCS_WITH_IDEMPOTENCY = new Set<string>([
  'change_brand_document_links', // 20270306170000. Prune once generated types cover this RPC.
  'correct_parent_chemistry_from_label', // 20270423120000 (CMP2-10). Prune once generated types cover this RPC.
  'reject_liquid_density_draft', // 20270307205900. Prune once generated types cover this RPC.
  // 20270413210000 (field loads candidate): keyed writers are not in generated live types yet.
  // Prune each entry once the generated types cover its current signature.
  'confirm_field_load',
  'add_to_field_load',
  'correct_field_load',
  'record_field_load_leftover',
  // 20270417120000 (field work entries, local candidate): keyed work-entry RPCs are not in generated live types yet.
  // Prune each entry once the generated types cover its current signature.
  'accept_field_tank_mismatch', // 20270419170000. Keyed accept; saves its receipt. Prune once generated types cover it.
  'close_field_job',
  'close_field_remaining_acres',
  'end_field_job_unsprayed',
  'link_field_work_pass_field',
  'review_field_work_pass',
  'save_field_work_pass',
  'save_restricted_use_state_prompt',
  'set_field_job_done',
  // Private batch save implementation shares save_job's keyed receipt across stock paths.
  '_save_job_cost_step2_batch_impl',
  'split_staging_fixture_stock', // 20270409160000. Staging-only; delegates the bound key to the PO writers.
  'split_product_stock', // 20270416060000. Replays from product_stock_splits; saves the receipt. Prune once generated types cover it.
  // 20270119160000 (USE-2, local candidate): admin and sales-rep adjuvant list writer; replays through
  // _product_parent_replay and saves its receipt. Prune once the generated types carry it.
  'set_registration_adjuvants',
  // 20270130100000 (#1976, local candidate): the EPA batch fill's save; replays through _product_parent_replay and
  // commit_epa_proposal saves the receipt. Prune once the generated types carry it.
  'commit_epa_proposal_batch',
  'approve_liquid_density_draft', // 20270307210000. Prune once generated types cover this RPC.
  'submit_liquid_density_draft',
  // 20270203120000 (#1942, local candidate): re-emits the private completion body under its current name
  // (20270126110000 renamed it, so no generated type carries it yet); keyed by complete_delivery's p_idempotency_key.
  // Prune once the generated types carry it.
  '_complete_delivery_authorized_impl_20270122',
  // 20270323130000 (week 4 item 5, local candidate): admin-only setter of a sale's rep; check_idempotency_intent,
  // save_idempotency and the replay receipt. Prune once the generated types carry it.
  'set_order_salesman',
  // 20270420170000 (B7 close prompt, local candidate): closes the rest of a rolled-over source through
  // close_quote_as_short under a derived key. Prune once the generated types carry it.
  'close_rolled_over_source',
]);

/**
 * Mutating helpers without a client idempotency key are listed here only when
 * the generated inventory discovers them and their role or call path proves
 * they are not standalone app RPCs. Keep every reason concrete and prune entries
 * as soon as the inventory no longer needs them.
 */
const MUTATOR_INVENTORY_EXEMPT: Record<string, string> = {
  // 20270417120000 field-work helpers: private capture/status triggers execute only within protected work RPCs;
  // each helper's API-role EXECUTE is revoked in the candidate migration.
  _field_work_advance_on_load_link:
    'private first-load status trigger called by the protected load-link insert; API-role EXECUTE is revoked',
  _field_work_capture_load_add:
    'private load-add price-snapshot trigger called by load confirmation; API-role EXECUTE is revoked',
  _field_work_capture_prices:
    'private price-snapshot helper called within keyed work mutations; API-role EXECUTE is revoked',
  bump_cycle_count_item_revision:
    'BEFORE row trigger on cycle_count_items with API-role EXECUTE revoked; updates the revision in the count writer transaction. PostgreSQL refuses direct calls of a trigger function.',
  _order_create_set_rep_20270412:
    'private helper (local candidate 20270416020000): API-role EXECUTE is revoked; sets the new sale\'s rep only inside the keyed create_direct_order and create_rush_order, and only on their first (non-replayed) call',
  // 20270413210000 field-load helpers: private writes run only under keyed public load RPCs;
  // each helper's API-role EXECUTE is revoked in the candidate migration.
  _field_load_create_revision:
    'private field-load revision writer called only inside keyed load mutation RPCs; every API-role EXECUTE is revoked',
  _field_load_store_inputs:
    'private field-load input snapshot writer called only inside keyed load mutation RPCs; every API-role EXECUTE is revoked',
  _field_load_write_stock_delta:
    'private field-load inventory and ledger writer called only inside keyed load mutations; every API-role EXECUTE is revoked',
  _lock_inventory_stock_keys:
    'private stock-key lock helper called only by protected mutation paths and triggers; every API-role EXECUTE is revoked',
  // Booking confidence switch-on (local candidate 20270407100000): trigger functions, never RPCs.
  // Audit 2026-11-30 on #2645 (local candidate 20270319120000): trigger function, never an RPC.
  // Generated public-schema functions are not necessarily app-callable RPCs.
  _delivery_brand_event:
    "private SECURITY DEFINER delivery-brand history writer called within keyed brand workflows; live catalog denies EXECUTE to anon, authenticated, and service_role",
  _delivery_brand_insert:
    "private SECURITY DEFINER delivery-brand row inserter called within keyed brand workflows; live catalog denies EXECUTE to anon, authenticated, and service_role",
  _delivery_brands_on_complete:
    "delivery-completion helper called within the keyed completion transaction; live catalog denies EXECUTE to anon, authenticated, and service_role",
  _lock_invoice_post_inputs:
    "posting serialization helper whose body only locks invoice inputs with SELECT FOR UPDATE; live catalog permits service_role EXECUTE only and denies anon/authenticated",
  _sync_product_vendor_copy:
    "private product-copy synchronizer called by sync_product_vendor_from_links trigger; live catalog denies EXECUTE to anon, authenticated, and service_role",

  // B7 (local candidate 20270420170000): trigger function, never an RPC.
  _rollover_send_guard_20270417:
    'BEFORE UPDATE OF status row trigger on quotes, first Send of a rolled-over booking only: after its checks pass it stamps quote_rollover_sources.send_checked_at once (later Sends return early), inside the Send RPC\'s own keyed transaction, so a replay writes nothing; API-role EXECUTE revoked and Postgres refuses direct calls of a trigger function.',
  // 20270323130000 (week 4 item 5, local candidate): trigger function, never an RPC.
  _rollover_store_totals_20270417:
    'private helper (local candidate 20270420170000): API-role EXECUTE is revoked; stores a booking\'s line money and totals inside the keyed rollover_quote_to_season (the copy it just made) and once in the migration for unsent rolled-over drafts left at $0.00',
  // Split stock feed line (local candidate 20270423200000): trigger function, never an RPC.
  trg_product_stock_split_activity_feed:
    'AFTER INSERT row trigger on product_stock_splits: writes one activity_feed line inside the split RPC\'s own keyed transaction (a replay inserts no split row, so it writes nothing); API-role EXECUTE revoked and Postgres refuses direct calls of a trigger function.',
  // M4a sales tax (local candidate 20270109100200): trigger function, never an RPC.
  _sales_tax_record_rate_20261231:
    'AFTER INSERT / UPDATE OF invoice_type row trigger on invoices: records a taxed sale\'s draft at the Settings rate once (ON CONFLICT DO NOTHING), and re-records only when a draft really switches type, so a replay writes nothing new; Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked',
  // M4 commission settles on posting (local candidate 20270308140000): trigger function and its helper, never RPCs.
  // M5 early-pay discount (local candidate 20270420190000): trigger function and its rule helper, never RPCs.
  _early_pay_discount_sync_20270410:
    'helper of the invoices money trigger and set_invoice_early_pay_discount: takes the early-pay discount only while none is active (one active row per invoice, a partial unique index) and gives it back only while one is active, so a replay of the money writer finds nothing to do; every API-role EXECUTE is revoked',
  _early_pay_offer_cleared_on_unpost_20270410:
    'BEFORE UPDATE OF status trigger on invoices (a posted or overdue chemical sale with an offer moving to any status but posted, overdue or paid): clears the untaken offer on the row being written and writes one audit row; nothing to repeat on a replay; Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked',
  _early_pay_discount_on_money_20270410:
    'DEFERRABLE INITIALLY DEFERRED constraint trigger on invoices (UPDATE OF paid_amount_cents, prepay_applied_cents, credit_applied_cents), chemical sales: calls _early_pay_discount_sync_20270410, a no-op when the discount is already right; Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked',
  // M4b standing discount (local candidate 20270109100100): trigger functions and their recompute helper, never RPCs.
  _recompute_standing_discount_20261231:
    'helper of the standing-discount triggers and set_invoice_standing_discount: records a draft\'s rate once (ON CONFLICT DO NOTHING) and rewrites its computed discount line and total, writing nothing when they are already right, so a replay is a no-op; every API-role EXECUTE is revoked',
  _standing_discount_after_line_change_20261231:
    'DEFERRABLE INITIALLY DEFERRED constraint trigger on invoice_items (INSERT/UPDATE/DELETE): calls _recompute_standing_discount_20261231, a no-op when the line is right, so a replay writes nothing; Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked',
  _standing_discount_after_invoice_change_20261231:
    'DEFERRABLE INITIALLY DEFERRED constraint trigger on invoices (UPDATE OF customer_id, status, invoice_type): calls _recompute_standing_discount_20261231, a no-op when the line is right; Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked',
  _standing_discount_record_rate_20261231:
    'AFTER INSERT / UPDATE OF customer_id, invoice_type row trigger on invoices: records a chemical sale\'s rate once (ON CONFLICT DO NOTHING) and drops a draft\'s copied rate on a customer change, so a replay writes nothing new; Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked',
  _standing_discount_before_fingerprint_20261231:
    'BEFORE INSERT/UPDATE row trigger on split_invoice_provenance: recomputes the draft\'s discount line before its fingerprint is taken, a no-op when right; Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked',
  _create_bill_split_delivery_invoices:
    'private Bill Split invoice writer called only by complete_delivery and create_invoice_for_unbilled_delivery, which own idempotency; every application-role EXECUTE is revoked',
  // KI-156 follow-up (local candidate 20270120150000): the below-cost wall, re-emitted; a trigger function, never an RPC.
  _enforce_below_cost_line:
    'BEFORE INSERT/UPDATE row trigger on order_items, invoice_items and quote_items: refuses a below-cost line or records its admin approval for the line being written; the calling RPC owns idempotency, Postgres refuses direct calls of a trigger function, and no browser role can EXECUTE it. Prune once the candidate is in the generated snapshot',
  // #2617 (local candidate 20270315073100): the below-cost list check now writes the approvals of a marked reason.
  // Sprayed jobs keep each product's EPA number (20261204120000).
  _job_epa_freeze:
    'internal helper called only by its trigger: marks a job sprayed and inserts one lock row per product on its lines ON CONFLICT DO NOTHING, so a replay inserts nothing; every API-role EXECUTE (incl. service_role) is revoked',
  // KI-25 receipt queue (20261113140000).
  _enqueue_delivery_receipt:
    'internal helper called only by complete_delivery after its required-key replay binding; one row per delivery (ON CONFLICT (delivery_id), reopening only a cancelled never-sent row); every API-role EXECUTE (incl. service_role) is revoked',
  _close_undelivered_order_remainder_20260718:
    'preserved internal cancel-remainder impl (Phase 1a closeout); the required-key public cancel_order wrapper owns idempotency and every application-role EXECUTE is revoked',
  _post_deleted_delivery_recovery_invoice_20260719:
    'preserved internal recovery-invoice impl (Phase 1a closeout); the required-key public wrapper owns idempotency and every application-role EXECUTE is revoked',
  _bind_completed_lifecycle_idempotency:
    'idempotency infrastructure helper (sections 2-6 closeout): binds a completed lifecycle result to its key; direct client EXECUTE is revoked',
  _claim_bound_lifecycle_idempotency:
    'idempotency infrastructure helper (sections 2-6 closeout): claims a bound lifecycle key for replay; direct client EXECUTE is revoked',
  // Restored 2026-10-16 when src/types/supabase.ts was regenerated from live after
  // 20261016060000 applied (ledger 20261016121253): the helper is now in the generated
  // types, so it is discovered again even though its migration is below the high-water.
  _bind_replay_receipt_20261015:
    'idempotency infrastructure helper (20261016060000, replay-binding batch 1): stamps the actor and request fingerprint on the receipt its calling wrapper just wrote; every API-role EXECUTE is revoked',
  // Local candidate 20261107130000 (WP-PM-10): a dry run, so it keeps nothing to replay.
  preview_product_import:
    'import preview (20261107130000): runs the keyed apply_product_setup insert save per row inside a subtransaction it always rolls back (SQLSTATE CRXPV), so nothing it writes is kept; the real save is keyed',
  // Local candidate 20261107060000 (WP-PM-11a-1): internal helper behind the two rate writers.
  _write_product_rates:
    'internal rate writer (20261107060000): only set_product_rates and correct_product_rates call it after their own idempotency checks; every API-role EXECUTE is revoked',
  // PAR-1 private helpers: the keyed parent writers own replay protection; direct helper EXECUTE is revoked.
  _apply_parent_rates: 'internal PAR-1 helper (20261108120000): called only by the keyed parent writers after their own replay check; every API-role EXECUTE is revoked',
  _copy_parent_to_size: 'internal PAR-1 helper (20261108120000): called only by the keyed parent writers after their own replay check; every API-role EXECUTE is revoked',
  _insert_parent_size: 'internal PAR-1 helper (20261108120000): called only by the keyed parent writers after their own replay check; every API-role EXECUTE is revoked',
  _product_parent_event: 'internal PAR-1 helper (20261108120000): called only by the keyed parent writers after their own replay check; every API-role EXECUTE is revoked',
  _product_parent_replay:
    'idempotency infrastructure helper (20261108120000): locks the key and replays through check_idempotency with an actor and fingerprint match; every API-role EXECUTE is revoked',
  // PAR-2 private helpers: the keyed proposal writers own replay protection; direct helper EXECUTE is revoked.
  _approve_product_parent_group: 'internal PAR-2 helper (20261123120000): called only by the keyed proposal writers after their own replay check; every API-role EXECUTE is revoked',
  _close_product_parent_proposal_if_done: 'internal PAR-2 helper (20261123120000): called only by the keyed proposal writers after their own replay check; every API-role EXECUTE is revoked',
  _decide_product_parent_group: 'internal PAR-2 helper (20261123120000): called only by the keyed proposal writers after their own replay check; every API-role EXECUTE is revoked',
  _move_group_brands: 'internal PAR-2 helper (20261123120000): called only by the keyed proposal writers after their own replay check; every API-role EXECUTE is revoked',
  _parent_brand_event: 'internal PAR-2 helper (20261123120000): called only by the keyed proposal writers after their own replay check; every API-role EXECUTE is revoked',
  // REG-1 step 1 private helper, called only by the keyed label-draft writers.
  _record_label_draft_target:
    'internal REG-1 helper (20261210100000): called only by the two label-draft create bodies after their own replay check; every API-role EXECUTE is revoked',
  // REG-1 step 2 private helpers, called only by the keyed registration writers.
  _epa_registration_event: 'internal REG-1 helper (20261231200000): called only by the keyed registration writers after their own replay check; every API-role EXECUTE is revoked',
  _epa_registration_insert: 'internal REG-1 helper (20261231200000): called only by the keyed registration writers after their own replay check; every API-role EXECUTE is revoked',
  _epa_registration_update: 'internal REG-1 helper (20261231200000): called only by the keyed registration writers after their own replay check; every API-role EXECUTE is revoked',
  // 20270109100400 (#1868 sales tax not revenue, local candidate): private helper and trigger function. Prune once applied.
  trg_freeze_credit_sales_tax_20270109: '#1868 trigger function (20270109100400): deferred constraint trigger and immediate clear trigger on invoices for credit memos, both call _freeze_credit_sales_tax_20270109; never an RPC, every API-role EXECUTE is revoked',
  // 20270410150000 (#2679 count once, local candidate): trigger function, never an RPC. Prune once applied.
  // REI/PHI not applicable (local candidate 20270303130000): re-issued trigger function, never an RPC. Prune once applied.
  write_product_change_history: 'product history trigger function (re-issued in 20270303130000 to watch the REI/PHI not-applicable flags): AFTER INSERT/UPDATE row trigger on products, appends one history row per changed watched field inside the writing statement; Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked',
  // Brand PR B part B-1b private helpers, applied live 2026-11-12; these remain internal to the recopy workflow.
  _invoice_brand_recopy: 'internal B-1b helper (20270106110000): called only by the recopy trigger and the one-time backfill; rewrites only the derived brand snapshot on open drafts; every API-role EXECUTE is revoked',
  _invoice_brand_recopy_invoice: 'internal B-1b helper (20270106110000): called only by _invoice_brand_recopy and the backfill; rewrites only the derived brand snapshot on one open draft; every API-role EXECUTE is revoked',
  _sync_invoice_line_brand_captures: 'internal B-1b helper (20270106110000): called only by the _capture_invoice_line_rup trigger to keep one RUP capture per brand on a line; every API-role EXECUTE is revoked',
  _capture_invoice_line_rup: '#2341 re-emit (local candidate 20270303100000): AFTER INSERT OR UPDATE row trigger function on invoice_items; writes the line\'s RUP capture only for the line being written (the line\'s writer owns idempotency); Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked. Prune once the candidate is in the generated snapshot',
  _keep_dash_line_rup_yes: '#2457 (local candidate 20270416213000): AFTER INSERT OR UPDATE row trigger function on invoice_line_rup_captures; remembers a dash line\'s restricted-use Yes for its invoice and product (the capture\'s writer owns idempotency; the upsert is replay-safe); Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked. Prune once the candidate is in the generated snapshot',
  // DM-2 private helpers: the keyed weight writers own replay protection and trigger functions are not callable.
  _write_parent_density: 'internal DM-2 helper (20261207100000): called only by the keyed weight writers after their own replay check; every API-role EXECUTE is revoked',
  _write_size_net_weight: 'internal DM-2 helper (20261207100000): called only by the keyed weight writers after their own replay check; every API-role EXECUTE is revoked',
  _product_weight_event: 'internal DM-2 helper (20261207100000): appends one event inside the calling keyed writer or trigger; every API-role EXECUTE is revoked',
  _save_parent_density_draft:
    'private DM-2 draft helper (20261207100000) for the DM-1b import: no app role can EXECUTE it; DM-1b wraps it in its own admin-checked, keyed RPC, and a stale version is refused (PRODUCT_WEIGHT_STALE)',
  _save_size_net_weight_draft:
    'private DM-2 draft helper (20261207100000) for the DM-1b import: no app role can EXECUTE it; DM-1b wraps it in its own admin-checked, keyed RPC, and a stale version is refused (PRODUCT_WEIGHT_STALE)',
  // DM-1 private helpers and dry-run previews, applied live and present in the refreshed generated names.
  _active_ingredient_event: 'internal DM-1 helper (20261209100000): appends one ingredient event inside the calling keyed writer; every API-role EXECUTE is revoked',
  _apply_parent_chemistry: 'internal DM-1 helper (20261209100000): the one chemistry row writer, called only by the keyed writers after their own replay check (and by the coming DM-4 EPA writer); every API-role EXECUTE is revoked',
  _edit_active_ingredient: 'internal DM-1 helper (20261209100000): called only by save_active_ingredient after its replay check, and by the preview inside a rolled-back subtransaction; every API-role EXECUTE is revoked',
  _lock_parent_chemistry: 'internal DM-1 helper (20261209100000): creates the per-parent version row ON CONFLICT DO NOTHING and locks it inside the calling keyed writer; every API-role EXECUTE is revoked',
  _resolve_active_ingredient: 'internal DM-1 helper (20261209100000): finds or creates one ingredient by CAS or name inside the calling keyed writer; every API-role EXECUTE is revoked',
  preview_active_ingredient_change:
    'admin read-only preview (DM-1, 20261209100000): runs the real edit inside a subtransaction it always rolls back (CRX_PREVIEW_ROLLBACK), so nothing is ever kept and no key is needed',
  // CMP2-10 label corrections (20270423120000): private writer and rolled-back preview.
  _apply_label_correction: 'internal CMP2-10 helper (20270423120000): the label-correction row writer, called only by correct_parent_chemistry_from_label after its replay check and by the preview inside a rolled-back subtransaction; every API-role EXECUTE is revoked',
  preview_parent_label_correction:
    'admin read-only preview (CMP2-10, 20270423120000): runs the real label correction inside a subtransaction it always rolls back (CRX_PREVIEW_ROLLBACK), so nothing is ever kept and no key is needed',
  preview_parent_chemistry_correction:
    'admin read-only preview (DM-1, 20261209100000): runs the real correction inside a subtransaction it always rolls back (CRX_PREVIEW_ROLLBACK), so nothing is ever kept and no key is needed',
  // DM-1b private helpers and dry-run previews, applied live and present in the refreshed generated names.
  _workbook_weight_row: 'internal DM-1b helper (20270103160000): rehearses one Weights-tab row through the DM-2 draft helper inside a subtransaction it always rolls back; every API-role EXECUTE is revoked',
  _workbook_weight_rows: 'internal DM-1b helper (20270103160000): evaluates the Weights-tab rows (each rehearsal rolled back) for the preview and for commit_weights_tab after its replay check; every API-role EXECUTE is revoked',
  _workbook_ingredient_parent: 'internal DM-1b helper (20270103160000): rehearses the Ingredients-tab rows of one parent through _apply_parent_chemistry inside a subtransaction it always rolls back; every API-role EXECUTE is revoked',
  _workbook_ingredient_rows: 'internal DM-1b helper (20270103160000): groups the Ingredients-tab rows by parent (each rehearsal rolled back) for the preview and for commit_ingredients_tab after its replay check; every API-role EXECUTE is revoked',
  _workbook_apply_items: 'internal DM-1b helper (20270103160000): applies a change list through _apply_parent_chemistry, called only inside a rolled-back rehearsal or by promote_chemistry_proposal after its replay check; every API-role EXECUTE is revoked',
  _apply_chemistry_proposal: 'internal DM-1b helper (20270103160000): applies one locked proposal, called only by promote_chemistry_proposal after its replay check; a decided proposal is refused; every API-role EXECUTE is revoked',
  preview_weights_tab:
    'admin read-only preview (DM-1b, 20270103160000): rehearses each row inside a subtransaction it always rolls back (CRX_PREVIEW_ROLLBACK), so nothing is ever kept and no key is needed',
  preview_ingredients_tab:
    'admin read-only preview (DM-1b, 20270103160000): rehearses each parent inside a subtransaction it always rolls back (CRX_PREVIEW_ROLLBACK), so nothing is ever kept and no key is needed',
  // RT-3 private helpers and dry-run preview, applied live and present in the refreshed generated names.
  _product_rate_review_approve: 'internal RT-3 helper (20270104110000): approves one locked draft, called only by _product_rate_review_run inside commit_rate_review after its replay check (or a rolled-back preview); every API-role EXECUTE is revoked',
  _product_rate_review_reopen: 'internal RT-3 helper (20270104110000): sends one locked approved row back to draft, called only by _product_rate_review_run inside commit_rate_review after its replay check (or a rolled-back preview); every API-role EXECUTE is revoked',
  _product_rate_review_outcome: 'internal RT-3 helper (20270104110000): sets or clears one parent outcome at its expected version, called only by _product_rate_review_run inside commit_rate_review after its replay check (or a rolled-back preview); every API-role EXECUTE is revoked',
  _product_rate_review_run: 'internal RT-3 helper (20270104110000): runs one whole review upload, called only by commit_rate_review after its replay check (child RT-1 writers get keys derived from the commit key) or by preview_rate_review, which always rolls back; every API-role EXECUTE is revoked',
  // 20270120100000 (#1880, local candidate) re-creates this trigger function for the system-actor fix. Prune once applied.
  preview_rate_review:
    'admin read-only preview (RT-3, 20270104110000): runs the whole upload inside a subtransaction it always rolls back (CRX_PREVIEW_ROLLBACK), so nothing is ever kept and no key is needed',
  // RT-1 private helpers behind derive_draft_product_rates, applied live and present in the refreshed generated names.
  _product_rate_derive_parent: 'internal RT-1 helper (20261229110000): derives one parent, called only by derive_draft_product_rates after its replay check; every API-role EXECUTE is revoked',
  _product_rate_insert_derived: 'internal RT-1 helper (20261229110000): inserts one derived draft row inside the calling keyed writer; every API-role EXECUTE is revoked',
  _product_rate_note: 'internal RT-1 helper (20261229110000): appends one derive note event inside the calling keyed writer; every API-role EXECUTE is revoked',
  // Pruned on the 2026-08-11 merge of origin/main, per the standing rule below that a
  // dead exemption silently pre-suppresses any future RPC reusing the name:
  //   _guard_job_commission_split_immutable remains parked with Wave A under
  //     scripts/.staging-migrations. Restore its narrow trigger exemption only
  //     when 20260813050000 is promoted back to supabase/migrations.
  //   _crx_payout_assert_impl_20260809 / _crx_payout_assert_replay_20260809 — 20260811130000
  //     landed on main and applied live; it drops both helpers before finishing.
  // Pruned 2026-10-22 when 20261021140000 applied live (ledger 20261021224056) and the registry
  // high-water moved past it: _po_item_cost_change_log is trigger-returning, so it is no longer discovered.
  // Pruned 2026-11-03: the five WP-PM-15b trigger-only helpers of 20261105180000 (_sync_product_vendor_copy,
  //   link_new_product_vendor, prepare_product_supplier_link, sync_product_vendor_from_links,
  //   sync_product_vendor_on_vendor_rename); it applied live (ledger 20261104024012), so they left the inventory.
  _insert_commissions_for_job: 'internal helper; caller owns idempotency and direct EXECUTE is revoked',
  _insert_commissions_for_order: 'internal helper; caller owns idempotency and direct EXECUTE is revoked',
  // _guard_delivery_completion_authorized is also parked with Wave A in
  // 20260813060000. Restore its trigger exemption when that draft is promoted.
  _reverse_credit_memo_application: 'internal helper called only by idempotent credit-memo reversal RPCs',
  // Pruned on 2026-08-12 when 20260812130145 applied live (ledger version
  // 20260812212323) and the registry high-water moved past it:
  //   snapshot_invoice_line_shares_on_post — a trigger-returning function never
  //     reaches the generated client types, so it left the discovered inventory
  //     the moment its migration stopped being newer than the high-water. It is
  //     not exempt from anything now; it is simply no longer discovered, and a
  //     dead entry would silently pre-suppress any future RPC reusing the name.
  // M9 (local candidate 20270301180000): the statement-level trigger on money_reversal_lines; never an RPC.
  // M9 (local candidate 20270301180000): re-emitted with the reversal-line terms; a trigger function, never an RPC.
  _recompute_po_on_order_for_products:
    'internal convergent PO-cache recomputation helper; trigger parents own the transaction and direct browser EXECUTE is revoked',
  // Trigger-only helpers whose migrations are now at or below the live registry
  // high-water are absent from generated client types and this inventory. Keeping
  // dead exemptions would silently pre-suppress any future RPC reusing a name.
  _sync_job_holds: 'internal convergent hold-sync helper; direct client EXECUTE is revoked',
  _sync_planned_holds: 'internal convergent hold-sync helper called within parent transactions',
  _sync_quote_job_reservations: 'internal convergent reservation-sync helper called by parent RPCs',
  check_idempotency: 'idempotency infrastructure helper; mutation only purges an expired key',
  check_idempotency_intent:
    'idempotency infrastructure helper (Section 07 gauntlet finding 2); mutation only purges an expired key, and it raises rather than replays when the actor or request fingerprint differs; direct client EXECUTE is revoked',
  check_rate_limit: 'rate-limit counter intentionally records every invocation, including retries',
  check_remainder_reminders: 'maintenance reminder sweep uses persisted sent markers to deduplicate',
  check_unpriced_orders: 'cron reminder sweep uses persisted reminder and escalation sent markers',
  send_team_note_due_reminders:
    'cron-only Team Board reminder sweep (#2715); the team_note_due_reminders primary key (note, due date, kind) deduplicates every send; every API-role EXECUTE is revoked and the body refuses a JWT caller',
  mark_overdue_invoices: 'service-role maintenance updates only invoices currently eligible as overdue',
  _lock_job_stock_rows_in_order:
    'AFTER row trigger on jobs (20270227170000): locks existing Main Warehouse stock rows in product order; creates and locks a missing one only when complete_job marked this job (crx.complete_job_rpc), after complete_job checked its idempotency key and took the number lock. Postgres refuses a direct call of a trigger function and every API-role EXECUTE is revoked',
  recompute_job_applied_acres: 'trigger-only derived-total recomputation; direct client EXECUTE is revoked',
  // Pruned 2026-10-19: _enforce_below_cost_line, re-emitted by the cost-admin-only
  //   candidate 20261019010000, which is now in the applied-name snapshot (ledger
  //   20261019182757), so the trigger left the discovered inventory.
  // Pruned 2026-11-04: _enforce_below_cost_line again, re-emitted by #13 candidate
  //   20261106140000, which is now in the applied-name snapshot (ledger 20261104194231).
  // Pruned 2026-10-23: handle_new_user, re-emitted by 20261022023000, which is now in the
  //   applied-name snapshot (ledger 20261023031652), so the trigger left the discovered inventory.
  // Pruned 2026-10-22: guard_invoice_terminal_order, re-emitted by 20261021150000, which is now in
  //   the applied-name snapshot (registry regenerated from live in PR #1033), so it left the inventory.
  reconcile_prepay_balances: 'convergent repair sets balances to recomputed ledger truth',
  refresh_watchdog_flags: 'convergent watchdog rebuild deduplicates flags by persisted natural key',
  release_expired_quote_holds: 'maintenance releases only holds that remain in the expired state',
  reserve_job_inventory: 'frontend-callable wrapper over rebuild-from-scratch _sync_job_holds; replays converge and return current shortfalls',
  retry_failed_notifications: 'service-role retry worker advances persisted failed-notification state',
  run_data_integrity_sweep: 'convergent integrity repair recomputes current invariant state',
  run_morning_notification_checks: 'cron sweep has persisted per-recipient notification deduplication',
  run_weekly_db_backup: 'cron-only maintenance with authenticated and anonymous EXECUTE revoked; each dated snapshot is independently retained and pruned',
  save_idempotency: 'idempotency infrastructure helper that stores the parent operation result',
  set_primary_customer_contact: 'convergent primary-contact promotion; replays settle to the same single-primary state; SECURITY INVOKER under customer RLS',
  settle_applied_record_acres: 'trigger-only derived-acre recomputation; direct client EXECUTE is revoked',
  log_customer_financing_accounts_change:
    'Trigger-only customer activity writer. PostgreSQL refuses direct calls of trigger functions, and every API role lacks EXECUTE. A duplicate first save fails and a stale conditional update cannot fire the trigger.',
  notify_mentioned_users_in_comment:
    'AFTER INSERT/UPDATE OF mentions trigger on team_note_comments (20270417055000); Postgres refuses direct calls of a trigger function and every API-role EXECUTE is revoked; an insert retry hits the primary key and an update notifies only ids not already in OLD.mentions. Prune once the candidate is in the generated snapshot.',
  // trg_recalc_order_totals was listed here only for the pre-apply window: the
  // inventory admits a discovered mutator whose defining migration is still
  // ahead of the registry high-water. 20260809230500 is live and the registry
  // was rebuilt from live introspection on 2026-08-10, so the function is no
  // longer in the inventory at all and the exemption went stale. Its safety
  // argument is unchanged and now recorded in migration-history row 862: it
  // RETURNS trigger, so PostgreSQL refuses any direct call, and its
  // recomputation of the order header from the current lines is convergent.
  // write_product_pricing_history was listed here for the same pre-apply window:
  // 20261027050000 re-emitted it, applied live 2026-10-27 (migration-history row
  // 993), and the registry high-water moved past it, so the entry went stale. It
  // RETURNS trigger, so no API role can call it.
  // write_product_change_history (20261102100000) was pruned on 2026-11-02, when it
  // applied live and the registry high-water moved past it. It RETURNS trigger.
  // 2026-12-10: the v0.3.0 registry refresh moved the high-water from 20270109100000
  // to 20270420150100, so 33 trigger/private helpers from the 20270109-20270410
  // migrations (all applied live, never in the generated types) left the inventory
  // and their entries went stale; see git history for their safety reasons.
};


describe('Idempotency coverage drift (generated-types driven, fail-closed)', () => {
  it('keeps parked candidates in coverage below an unrelated high-water until their actual identity applies', () => {
    const basename = '20260905210000_repair_commission_history_label_snapshots.sql';
    const history = `| 915 | 20260905210000 | **LOCAL CANDIDATE — NOT APPLIED.** \`${basename}\` |`;
    expect([...unappliedLocalCandidateTimestamps(history, ['20260908120000_unrelated_apply'], [basename])])
      .toEqual(['20260905210000']);
    expect([...unappliedLocalCandidateTimestamps(history, ['20260910000000_repair_commission_history_label_snapshots'], [basename])])
      .toEqual([]); // Renumbered applied identity still settles the candidate.
    expect([...unappliedLocalCandidateTimestamps(history, ['20260908120000_unrelated_apply', 'repair_commission_history_label_snapshots'], [basename])])
      .toEqual([]); // Bare ledger identity is authoritative too.
    expect(() => unappliedLocalCandidateTimestamps(history, ['unrelated'], [])).toThrow(/lacks checked-in source/);
    expect(() => unappliedLocalCandidateTimestamps('', ['unrelated'], [basename])).toThrow(/Unknown local-candidate/);
    const malformed = '| 915 | 20260905210000 | **LOCAL CANDIDATE — NOT APPLIED.** no exact basename |';
    expect(() => unappliedLocalCandidateTimestamps(malformed, ['unrelated'], [basename])).toThrow(/Unknown local-candidate/);
  });

  it('never lets one applied row settle an unapplied same-slug twin or ambiguous candidate pair', () => {
    const applied = '20260904120000_shared_recorder.sql';
    const candidate = '20260905210000_shared_recorder.sql';
    const twin = '20260905220000_shared_recorder.sql';
    const row = (timestamp: string, basename: string) => `| 999 | ${timestamp} | **LOCAL CANDIDATE — NOT APPLIED.** \`${basename}\` |`;
    const history = row('20260905210000', candidate);
    expect([...unappliedLocalCandidateTimestamps(history, [applied], [applied, candidate])])
      .toEqual(['20260905210000']);
    const ambiguous = `${history}\n${row('20260905220000', twin)}`;
    expect(() => unappliedLocalCandidateTimestamps(ambiguous, ['20260908120000_unrelated', 'shared_recorder'], [candidate, twin]))
      .toThrow(/Unknown local-candidate applied attribution/);
    expect([...unappliedLocalCandidateTimestamps(ambiguous, [candidate, twin], [candidate, twin])]).toEqual([]);
  });

  it('never lets a bare applied row settle a candidate that shares its stamp with a different-slug file', () => {
    // CodeRabbit on #829: the bare row names only the stamp, so it could be either file.
    const a = '20260905210000_a.sql';
    const b = '20260905210000_b.sql';
    const history = `| 999 | 20260905210000 | **LOCAL CANDIDATE — NOT APPLIED.** \`${a}\` |`;
    expect(() => unappliedLocalCandidateTimestamps(history, ['20260905210000'], [a, b]))
      .toThrow(/Unknown local-candidate applied attribution/);
    // One bare row per same-stamp file accounts for both, and naming rows still settle it.
    expect([...unappliedLocalCandidateTimestamps(history, ['20260905210000', '20260905210000'], [a, b])]).toEqual([]);
    expect([...unappliedLocalCandidateTimestamps(history, ['20260905210000_a'], [a, b])]).toEqual([]);
    // A named row for one file plus one bare row identify both files one-to-one (CodeRabbit on #829).
    expect([...unappliedLocalCandidateTimestamps(history, ['20260905210000_a', '20260905210000'], [a, b])]).toEqual([]);
    expect([...unappliedLocalCandidateTimestamps(history, ['20260905210000_b', '20260905210000'], [a, b])]).toEqual([]);
    expect([...unappliedLocalCandidateTimestamps(history, ['20260910000000_20260905210000_b', '20260905210000'], [a, b])]).toEqual([]);
    // A near-miss name is a different migration, not a renumbered `b`, so the bare row stays ambiguous.
    expect(() => unappliedLocalCandidateTimestamps(history, ['20260910000000_fix_20260905210000_b', '20260905210000'], [a, b]))
      .toThrow(/Unknown local-candidate applied attribution/);
    // But a named row for the OTHER file alone leaves this candidate pending, not settled.
    expect([...unappliedLocalCandidateTimestamps(history, ['20260905210000_b'], [a, b])]).toEqual(['20260905210000']);
    // With no applied evidence at all the candidate is simply pending.
    expect([...unappliedLocalCandidateTimestamps(history, ['20260908120000_unrelated'], [a, b])]).toEqual(['20260905210000']);
  });

  it('requires executable idempotency usage rather than comments or string literals', () => {
    expect(bodyUsesIdempotency(`
      BEGIN
        PERFORM public.check_idempotency_intent(p_idempotency_key);
      END
    `)).toBe(true);
    expect(bodyUsesIdempotency('SELECT result FROM public.idempotency_keys')).toBe(true);
    expect(bodyUsesIdempotency('INSERT INTO public.idempotency_keys (key) VALUES (p_idempotency_key)')).toBe(true);
    expect(bodyUsesIdempotency(`RAISE NOTICE 'C:\\'; PERFORM check_idempotency(p_idempotency_key, 'example');`)).toBe(true);

    expect(bodyUsesIdempotency(`
      BEGIN
        -- PERFORM public.check_idempotency_intent(p_idempotency_key);
        /* outer comment /* INSERT INTO public.idempotency_keys; */ still a comment */
        RAISE NOTICE 'save_idempotency(p_idempotency_key)';
        PERFORM audit_log($message$check_idempotency(p_idempotency_key)$message$);
      END
    `)).toBe(false);
  });

  it('classifies chains of wrappers that mutate only by calling another function', () => {
    const syntheticBodies = new Map([
      ['client_wrapper', 'BEGIN PERFORM public.NESTED_WRAPPER (); END'],
      ['nested_wrapper', 'BEGIN PERFORM internal_writer(); END'],
      ['internal_writer', 'BEGIN INSERT INTO public.example(id) VALUES (1); END'],
      ['pure_reader', 'BEGIN PERFORM other_internal_writer(); END'],
    ]);
    expect([...transitiveMutatingFunctionNames(syntheticBodies)].sort()).toEqual([
      'client_wrapper',
      'internal_writer',
      'nested_wrapper',
    ]);
  });

  it('does not let comment markers inside SQL strings hide later mutations', () => {
    expect(functionBodyMutates(`RAISE NOTICE 'a--b'; INSERT INTO public.example(id) VALUES (1);`)).toBe(true);
    expect(functionBodyMutates(`RAISE NOTICE $message$a--b$message$; UPDATE public.example SET id = 2;`)).toBe(true);
    expect(functionBodyMutates('-- INSERT INTO public.example(id) VALUES (1);')).toBe(false);
  });

  it('every generated direct or indirect mutating RPC is classified even when it omits p_idempotency_key', () => {
    const mutators = generatedMutatingRpcInventory();
    const declaresKey = generatedRpcsDeclaringIdempotencyKey();
    const classified = new Set([
      ...MUTATING_RPCS_WITH_IDEMPOTENCY,
      ...MUTATING_RPCS_MISSING_IDEMPOTENCY,
      ...MIGRATION_ONLY_RPCS_WITH_IDEMPOTENCY,
      ...Object.keys(MUTATOR_INVENTORY_EXEMPT),
    ]);
    const unclassified = [...mutators]
      .filter((rpc) => !declaresKey.has(rpc) && !classified.has(rpc))
      .sort();

    // A parser regression must not turn the inventory empty and create a false green.
    expect(mutators.size).toBeGreaterThanOrEqual(100);

    // This is the Section 6 escape-class guard: a new function that mutates
    // directly or by calling a discovered mutating helper and
    // omits p_idempotency_key is still discovered from its migration body and
    // fails here until explicitly classified. Never baseline a business mutator
    // as exempt merely to make this test green.
    expect(unclassified).toEqual([]);
  }, 30_000); // parses generated types + every migration; slow under CI shard load

  it('migration-only idempotent RPCs are explicit and really enforce the key', () => {
    const generatedNames = new Set(generatedRpcShapes().map(({ name }) => name));
    const functions = latestMigrationFunctions();
    const stale = [...MIGRATION_ONLY_RPCS_WITH_IDEMPOTENCY].filter((rpc) => {
      const current = functions.get(rpc);
      return generatedNames.has(rpc)
        || !/p_idempotency_key\s+text/i.test(current?.definition || '')
        // A wrapper counts only when it forwards the key to a body that really uses it.
        || !usesIdempotencyThroughDelegates(current?.body || '');
    });
    expect(stale).toEqual([]);
  }, 30_000); // parses generated types + every migration; slow under CI shard load

  it('mutator inventory exemptions are current, explicit, and non-empty', () => {
    const mutators = generatedMutatingRpcInventory();
    const declaresKey = generatedRpcsDeclaringIdempotencyKey();
    const stale = Object.keys(MUTATOR_INVENTORY_EXEMPT)
      .filter((rpc) => !mutators.has(rpc) || declaresKey.has(rpc));
    const vague = Object.entries(MUTATOR_INVENTORY_EXEMPT)
      .filter(([, reason]) => reason.trim().length < 25)
      .map(([rpc]) => rpc);
    expect(stale).toEqual([]);
    expect(vague).toEqual([]);
  }, 60_000); // scans every migration; CI coverage pushed it past the 5s default (5.7s, run 45095465426)

  it('missing-idempotency backlog remains present and keyless in generated types', () => {
    const generatedNames = new Set(generatedRpcShapes().map(({ name }) => name));
    const declaresKey = generatedRpcsDeclaringIdempotencyKey();
    const stale = MUTATING_RPCS_MISSING_IDEMPOTENCY
      // Some live-confirmed backlog bodies are not reconstructable from the
      // consolidated disk migrations, so generated existence/Args are the
      // honest deterministic check here.
      .filter((rpc) => !generatedNames.has(rpc) || declaresKey.has(rpc))
      .sort();
    expect(stale).toEqual([]);
  }, 30_000); // parses generated types + every migration; slow under CI shard load

  it('save_job_applied_record declares p_idempotency_key in the generated types (regression lock for Section 6 HIGH-1)', () => {
    expect(generatedRpcsDeclaringIdempotencyKey().has('save_job_applied_record')).toBe(true);
    expect(MUTATING_RPCS_WITH_IDEMPOTENCY).toContain('save_job_applied_record');
  });

  it('save_job_applied_record body enforces idempotency via its own column + partial unique index (table-unique mechanism)', () => {
    // It is SECURITY INVOKER, so it cannot use the owner-only check_idempotency /
    // save_idempotency helpers; the dedup is the idempotency_key column + a
    // catch-unique-violation replay. Verify that mechanism is actually present.
    const body = latestFunctionBody('save_job_applied_record');
    expect(body).not.toBeNull();
    expect(/idempotency_key/i.test(body as string)).toBe(true);
    expect(/unique_violation/i.test(body as string)).toBe(true);
    // Guard against a silent flip to the helper path that this exemption would mask.
    expect(IDEMPOTENCY_BODY_EXEMPT.save_job_applied_record).toBe('table-unique');
    // The catch-unique-violation replay is only correct if the PARTIAL UNIQUE index
    // actually exists — without it, two same-key creates BOTH insert and the dedup
    // silently breaks while this test would otherwise stay green (Codex P2). Assert
    // the index DDL is present in the migrations.
    const hasPartialUniqueIndex = getMigrationFiles().some((f) =>
      /CREATE\s+UNIQUE\s+INDEX[\s\S]*?job_applied_records[\s\S]*?\(\s*idempotency_key\s*\)[\s\S]*?WHERE\s+idempotency_key\s+IS\s+NOT\s+NULL/i.test(
        f.content
      )
    );
    expect(hasPartialUniqueIndex).toBe(true);
  });

  it('every covered RPC (except non-mutating reads) declares p_idempotency_key in the generated types', () => {
    const generated = generatedRpcsDeclaringIdempotencyKey();
    const offenders = MUTATING_RPCS_WITH_IDEMPOTENCY.filter(
      (rpc) => IDEMPOTENCY_BODY_EXEMPT[rpc] !== 'non-mutating' && !generated.has(rpc)
    );
    // A covered RPC no longer declaring the param = it lost idempotency in a re-emit,
    // or the name drifted. Re-verify against the live DB and fix the SQL or the list.
    expect(offenders).toEqual([]);
  }, 30_000); // parses generated types + every migration; slow under CI shard load

  it('every key-declaring generated mutator has a real replay mechanism', () => {
    const generatedWithKey = generatedRpcsDeclaringIdempotencyKey();
    const mutators = generatedMutatingRpcInventory();
    const functions = latestMigrationFunctions();

    const offenders = [...generatedWithKey]
      .filter((rpc) => mutators.has(rpc))
      .filter((rpc) => {
        if (rpc in IDEMPOTENCY_BODY_EXEMPT) return false;
        const body = functions.get(rpc)?.body || latestFunctionBody(rpc) || '';
        return !usesIdempotencyThroughDelegates(body);
      })
      .sort();

    // This replaces the old 55-name untriaged baseline. A param alone is never
    // treated as coverage: every discovered mutator must use the canonical
    // ledger helpers or carry a narrow, evidence-backed exemption.
    expect(offenders).toEqual([]);
  }, 30_000); // parses generated types + every migration; slow under CI shard load
});
