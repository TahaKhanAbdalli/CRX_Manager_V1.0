/**
 * Sanitize database/RPC error messages before displaying to users.
 * Strips PostgreSQL constraint names, table names, and column references
 * that could leak schema information.
 */

const CONSTRAINT_PATTERNS: Array<[RegExp, string]> = [
  [/^REBATE_CLAIM_ORDER_CUSTOMER_MISMATCH\b/, 'Choose a customer billed on the selected order'],
  [/^REBATE_CLAIM_PROGRAM_PRODUCT_MISMATCH\b/, 'The selected product does not match this rebate program. Choose the product named in the program'],
  [/^REBATE_CLAIM_ORDER_DELETED\b/, 'The selected order was deleted. Choose another order'],
  [/^REBATE_CLAIM_LINKS_CHANGED_RETRY\b/, 'Nothing was saved. Refresh Rebates and select the claim details again'],
  [/^REBATE_PROGRAM_NOT_FOUND\b/, 'This rebate program was already deleted. The list has been refreshed'],
  [/^CLAIM_AMOUNT_INVALID\b/, 'Claim amount must be more than $0.00'],
  [/^PAGE_ACCESS_DENIED: customers$/, 'You do not have access to Customers. Ask an administrator if you need access'],
  // _require_page_access raises 'PAGE_ACCESS_DENIED: <page>' (one or more page keys).
  [/^PAGE_ACCESS_DENIED(?::\s*[a-z, -]+)?$/, 'You do not have access to this page. Ask an administrator if you need access'],
  [/^PRODUCT_WEIGHT_REVIEW_NOT_OPEN\b/, 'Nothing was saved. Weight review changed. Check the current Weight card before trying again'],
  // M9 (20270301180000): a Prepayment Manager check's amount is locked; a check with an application is not deleted.
  [/^PREPAY_CHECK_AMOUNT_LOCKED\b/, "Nothing was saved. A prepayment check's amount cannot be edited. To correct a mistyped check, delete the whole check and enter it again"],
  [/^PREPAY_EDIT_DUPLICATE_RECEIPT\b/, 'Nothing was saved. Another receipt already has this check number and amount'],
  // 20270429110000 (v0.5.0 apply review 4): a check number only with a check; Start never moves a batch job.
  [/^PAYMENT_CHECK_NUMBER_NOT_CHECK\b/, 'Nothing was saved. A check number can be entered only for a check payment. Choose Check as the method, or clear the check number'],
  [/^BATCH_JOB_START_FORBIDDEN\b/, 'This job takes stock in batches, so it is not started here. It starts from field work: its first confirmed load, a saved work pass or Job done'],
  [/^PREPAY_OVERPAYMENT_LOCKED\b/, "Nothing was saved. An overpayment's amount comes from its payment, so it cannot be edited or deleted here. To undo it, void the payment"],
  // #3629: statements show prepayment, so a customer whose stored balance disagrees with its credits cannot be printed.
  [/^PREPAY_BALANCE_DRIFT\b/, "A customer's stored prepayment balance doesn't match their prepayment credits, so statements can't be produced. Ask an admin to check prepayments"],
  [/^HISTORICAL_BALANCE_RECONSTRUCTION_UNAVAILABLE\b/, 'This statement date is in the past and either a payment, prepayment or write-off was entered after it, or the customer has no invoice posted before it, so the statement would be wrong. Use today\'s date or a later date'],
  [/^PREPAY_CHECK_APPLIED\b/, 'Nothing was deleted. Part of this check was applied to an invoice, so the check cannot be deleted'],
  [/^RECEIVING_SHORT_FILLS_LINE\b/, 'Nothing was received. Check the current PO balance and review again. Choose Good if the delivery fills the line.'],
  [/^RECEIVING_CONDITION_NOT_USABLE\b/, 'Nothing was received. Enter only the usable quantity. Set aside any exceptions and report them using Create Task on the purchase order.'],
  // KI-85: stock may be placed only at Main Warehouse until transfers exist; nothing was received or added.
  [/^UNKNOWN_STORAGE_LOCATION\b/, 'Nothing was saved. Stock can go only into Main Warehouse until transfers between warehouses exist. Choose Main Warehouse and try again'],
  // #2000 (20270201120000): an inactive customer gets no new orders, deliveries, holds or spray jobs.
  [/^CUSTOMER_INACTIVE_NEW_WORK\b/, 'Nothing was saved. This customer is inactive. An admin or sales rep must reactivate the customer before new orders, deliveries, stock holds or spray jobs are added'],
  // #2089 (20270308130000): no sales invoice is created or posted, and no invoice restored or moved, for an inactive customer (credit memos and payment corrections allowed).
  [/^CUSTOMER_INACTIVE_POSTING\b/, 'Nothing was saved. This customer is inactive. An admin or sales rep must reactivate the customer before a sales invoice is created or posted for them, or an invoice is restored or moved to them'],
  // 20270226213000 (#2331): a delivery line's quantities must be finite numbers.
  [/violates check constraint "delivery_items_quantity(_delivered)?_finite_chk"/, 'Nothing was saved. Delivery quantities must be ordinary numbers. Reload the delivery and enter them again'],
  [/violates check constraint "inventory_holds_source_needs_customer"/, 'Nothing was saved. A stock hold for a spray job or quote must name its customer'],
  [/^WORK_CUSTOMER_MOVE_NOT_ALLOWED\b/, 'Nothing was saved. Only an admin or sales rep can move an order, delivery, stock hold or spray job to another customer or order, or reopen a delivery'],
  // Product price sheet: the server refuses a used, expired or someone else's sheet, or a sheet listing a product twice.
  [/^(?:WORKBOOK_V2_EXPORT_REQUIRED|WORKBOOK_EXPORT_INVALID_OR_EXPIRED|WORKBOOK_EXPORT_CONSUMED_OR_EXPIRED)\b/,
   'No prices were changed. This price sheet can no longer be used: it was already applied, is more than 7 days old, came from an older template, or was downloaded by another user. Download a fresh price sheet and make your changes in it'],
  // Supplier Pricing (phase 1b upsert_product_supplier_link): a link needs SKU, price unit and pack description.
  [/^SUPPLIER_LINK_REUSE_FIELDS_REQUIRED\b/,
   'Nothing was saved. Fill in Supplier SKU, Supplier price unit and Supplier pack description, then save the link again'],
  [/^SUPPLIER_PRODUCT_NAME_REQUIRED\b/, 'Nothing was saved. Fill in Supplier Product name, then save the link again'],
  // Supplier Pricing (20270305200000): bounds that keep the converted cost per inventory unit a sane number.
  [/^SUPPLIER_CONVERSION_INVALID\b|violates check constraint "product_supplier_links_conversion_floor"/,
   'Nothing was saved. Inventory units per supplier unit must be a number of at least 0.001, with at most 8 decimals'],
  [/violates check constraint "supplier_price_observations_package_quantity_floor"/,
   'Nothing was saved. Package quantity must be 0.001 or more'],
  [/violates check constraint "supplier_price_observations_cost_ceiling"/,
   'Nothing was saved. A supplier cost cannot be more than $10,000,000 for one line. Check the amount'],
  [/violates check constraint "supplier_price_import_rows_pending_bounds"/,
   'Nothing was saved. A quote line needs a package quantity of 0.001 or more and a cost of $10,000,000 or less. Check the line and try again'],
  [/^PRICING_DUPLICATE_PRODUCT_ID\b/, 'No prices were changed. The same product appears on more than one row of the price sheet. Download a fresh price sheet and make your changes in it, without copying or pasting product rows'],
  [/^PRODUCT_CATEGORY_RETIRED\b/, 'This category is retired. Choose an active category'],
  [/^PRODUCT_CATEGORY_NAME_REQUIRED\b/, 'Enter a category name'],
  [/^PRODUCT_CATEGORY_FIELDS_REQUIRED\b/, 'Choose a category status and sort order'],
  [/^PRODUCT_CATEGORY_NAME_TOO_LONG\b/, 'Use 100 characters or fewer for a category name'],
  [/^PRODUCT_CATEGORY_ALREADY_EXISTS\b/, 'Use the existing category name'],
  [/^PRODUCT_SETUP_INVALID: product name\b/, 'Enter a product name without outside spaces'],
  [/^PRODUCT_SETUP_INVALID: SKU\b/, 'Enter an SKU without outside spaces, or leave it blank'],
  [/^PRODUCT_SETUP_INVALID: rate per acre\b/, 'Rate Per Acre must be zero or greater'],
  [/^PRODUCT_SETUP_INVALID: EPA number\b/, 'Enter a valid EPA number format'],
  [/^PRODUCT_SETUP_INVALID: REI hours\b/, 'REI hours must be zero or greater'],
  [/^PRODUCT_SETUP_INVALID: PHI days\b/, 'PHI days must be zero or greater'],
  [/product_setup_category_fk/, 'Choose a category from the product category list'],
  [/product_setup_name_check/, 'Enter a product name without spaces at either end'],
  [/product_setup_sku_check/, 'Enter a SKU without spaces at either end, or leave it blank'],
  [/products_sku_unique/, 'Another product already has this SKU'],
  [/products_container_type_check/, 'Choose a container type: Jug, Drum, Pallet, Mini-Bulk, Shuttle, Bag, Tote, Ea or Jar'],
  [/products_active_name_unique/, 'Another active product already has this name'],
  [/cycle_counts_one_open_per_warehouse/, 'Nothing was saved. This warehouse already has an open count; finish or cancel it first'],
  [/product_setup_rate_check/, 'Rate Per Acre must be zero or greater'],
  [/product_setup_epa_check/, 'Enter an EPA number like 524-475 or 100-1234-5905. This checks format only'],
  [/product_setup_rei_check/, 'REI (hours) must be zero or greater'],
  [/product_setup_phi_check/, 'PHI (days) must be zero or greater'],
  // A retry key is bound to the person and the exact request that first used it; the database
  // refuses it for anything else and changes nothing.
  [/^IDEMPOTENCY_INTENT_MISMATCH\b/,
   'Nothing was changed. This retry belonged to a different, earlier request. Refresh the page to see what that request did, then try again'],
  [/^IDEMPOTENCY_ACTOR_MISMATCH\b/,
   'Nothing was changed. This retry belongs to another user. Reload the page and try again'],
  // The first attempt committed under this key, usually a lost reply followed by an edit.
  [/^IDEMPOTENCY_ARGUMENT_MISMATCH\b/,
   'This attempt was not saved, but an earlier attempt with different details may have saved. Check the record before entering it again'],
  // KI-27: this stuck request was cleared, so the database refuses to save it now.
  [/^IDEMPOTENCY_REQUEST_RETIRED\b/,
   'Nothing was changed. This request was cleared after it got stuck. Check the record, then enter it again as a new request if it is still needed'],
  [/^IDEMPOTENCY_(?:RESULT_INVALID|RECEIPT_MISSING)\b/,
   'Nothing was changed now: the outcome of this request could not be confirmed. Refresh the page before trying again'],
  // allocate_payment (20270316150000): the whole payment rolled back.
  [/^STALE_INVOICE_LIST:/, "Nothing was saved. This customer's open invoices changed since the payment was allocated. Reload the invoices and allocate it again"],
  [/^STALE_INVOICE_LIST_INVALID\b/, 'Nothing was saved. The invoice list could not be checked. Reload the page and enter the payment again'],
  // save_invoice (20270408120000): the invoice was posted, voided or cancelled after it was opened.
  [/^INVOICE_SAVE_NOT_DRAFT\b/, 'Nothing was saved. This invoice was posted or changed by someone else after you opened it. Reload it to see the current version'],
  // Delivery edit "Unassigned" (20270225170000, 20270226163000): the whole edit rolled back.
  [/^DRIVER_CHANGED\b/, 'Nothing was saved. The driver was changed since you opened this form. The page now shows the current driver; edit again if needed'],
  [/^DRIVER_CLEAR_STARTED\b/, 'Nothing was saved. This delivery has started, so it cannot be unassigned. The page now shows it; pick another driver if needed'],
  [/^Cannot edit delivery items once delivery is in progress/, 'Nothing was saved. This delivery has started, so its items cannot be edited. The page now shows it'],
  // A completion retried under a fresh key after an earlier attempt already completed the record.
  [/^Delivery must be in_progress to complete \(current status: completed\)/,
   'This delivery is already completed. Refresh the page to see it'],
  // Goal 5 (migration 20261022075000): a completion needs its proof saved first. Nothing changed.
  [/^COMPLETION_EVIDENCE_REQUIRED\b/,
   'This version of the app is out of date. Reload the app, then open the delivery to check whether it is already completed before completing it again'],
  // Every evidence refusal: THIS attempt changed nothing. An earlier attempt may still have completed
  // the delivery (a lost reply), so the pages reload it after any refusal.
  [/^COMPLETION_EVIDENCE_INVALID\b/,
   'This attempt made no change (no stock or invoice change): the proof sent with it was not accepted. The delivery may already be completed by an earlier attempt; check it before trying again'],
  [/^COMPLETION_EVIDENCE_LOCKED\b/,
   'This attempt made no change (no stock or invoice change): the proof saved with a completed delivery cannot be changed or removed. The delivery may already be completed by an earlier attempt; check it before trying again'],
  [/^COMPLETION_EVIDENCE_NOT_RECORDED\b/,
   'This attempt made no change (no stock or invoice change): the proof could not be recorded. The delivery may already be completed by an earlier attempt; check it before trying again'],
  [/^SIGNATURE_IMAGE_MISSING\b/,
   'This attempt made no change (no stock or invoice change): the signature did not reach the server. Check your signal, then try again'],
  [/^PAPER_TICKET_PHOTO_MISSING\b/,
   'This attempt made no change (no stock or invoice change): no photo of the signed paper ticket is saved on it. Take the photo, then tap Complete'],
  [/^LEFT_AT_SITE_PHOTO_MISSING\b/,
   'This attempt made no change (no stock or invoice change): no photo of where it was left is saved on it. Take the photo, then tap Complete'],
  [/^LEFT_AT_SITE_SIGNER_MISMATCH\b/,
   'This attempt made no change (no stock or invoice change): a delivery left at the site is signed "No one present — left at site". Reload the stop and try again'],
  [/^NO_PROOF_ADMIN_ONLY\b/,
   'This attempt made no change (no stock or invoice change): only an admin can record a delivery without proof. The delivery may already be completed by an earlier attempt; check it before trying again'],
  [/^NO_PROOF_REASON_REQUIRED\b/,
   'This attempt made no change (no stock or invoice change): write why there is no proof, 10 to 500 characters'],
  [/^NO_PROOF_SIGNER_MISMATCH\b/,
   'This attempt made no change (no stock or invoice change): a delivery recorded without proof is signed "No proof — recorded by office". Reload the page and try again'],
  [/^Job must be in_progress before completion\. Current status: completed\./,
   'This job is already completed. Refresh the page to see it'],
  [/^GENERIC_FIELD_CUTOVER_(?:IN_PROGRESS|ISOLATION|STALE_CALL)(?::|$)/,
   'No invoice was changed. An invoice update is finishing; wait a moment, then try Save again'],
  [/^FIELD_APPLICATION_VIA_SAVE_INVOICE_NOT_ALLOWED(?::|$)/,
   'Create this field invoice from its job, blend ticket, or the Field Application screen'],
  [/^FIELD_APP_INVOICE_REQUIRED(?::|$)/,
   'Nothing was saved. This invoice is not a field application invoice, so it cannot be edited here. Open it from Invoices instead'],
  [/^CUSTOMER_SCOPE_DENIED\b/i,
   'You can only work with customers assigned to you'],
  // Reps work with any customer (2026-10-13, migration 20261013220000) with these exceptions.
  [/^REP_CANNOT_REASSIGN\b/i,
   'Only an admin can change which sales rep a customer is assigned to'],
  [/^OFFICE_CANNOT_ASSIGN_REP\b/i,
   'Office can create the customer without a sales rep. Ask an admin to assign a rep'],
  // Mason 2026-11-25 (20270309010000): no commission payout batch is created or paid until M16 is live.
  [/^COMMISSION_PAYOUTS_OFF_UNTIL_M16\b/,
   'Nothing was created or paid. Commission payouts are switched off until commission-on-payment (M16) is live. Voiding an existing payment still works'],
  // Admin-only since 2026-10-14 (migration 20261027080200).
  [/^COMMISSION_SPLIT_ADMIN_ONLY\b/i,
   "Only an admin can set or change a customer's default commission split"],
  // Admin-only since 2026-11-01 (migration 20261111100000).
  [/^TIER_ADMIN_ONLY\b/i,
   "Only an admin can set or change a customer's price tier"],
  [/^CREDIT_LIMIT_ADMIN_ONLY\b/i,
   "Only an admin can set or change a customer's credit limit"],
  [/^FINANCE_CHARGE_NEGATIVE\b/,
   'Nothing was saved. Finance-charge grace days cannot be negative, and the rate must be zero or a positive number'],
  [/^QUOTE_TIER_PLANNED_VIA_SAVE_QUOTE\b/i,
   "A booking's tier and planned flag change only by saving the quote"],
  [/^SALESMAN_SCOPE_DENIED\b/i,
   "Sales reps work under their own name: choose yourself as the salesman, or ask an admin to handle another salesman's work"],
  [/^INVOICE_SCOPE_DENIED\b/i,
   'You can only change or post invoices under your own name'],
  [/^CUSTOMER_HAS_OPEN_INVOICES\b/i,
   'This customer has posted or overdue invoices. Resolve them before deactivating the customer'],
  // Purchase-order cost corrections (20261021140000, Mason 2026-10-20).
  [/^PO_COST_REASON_REQUIRED\b/i,
   'Say why the cost of a received line is changing'],
  [/^PO_COST_REASON_TOO_LONG\b/i,
   'Keep the reason to 500 characters'],
  [/^PO_COST_CHANGED_SINCE_LOADED\b/i,
   'A line’s cost or product changed since you opened this purchase order. Nothing was saved. Review the reloaded lines and save again'],
  [/^PO_EXPECTED_(?:COST_INVALID|PRODUCT_INVALID|PAIR_REQUIRED)\b/i,
   'The purchase order line details could not be verified. Reload the purchase order and try again'],
  [/^PO_CANCELLED\b/i,
   'This purchase order is cancelled, so its cost cannot change'],
  [/^PO_COST_BELOW_BILLED\b/i,
   'This would put the vendor bills more than 5% over what has arrived on the purchase order, or over its ordered total. Void or adjust the bill first'],
  [/^PO_BILLED_LINES_LOCKED\b/,
   "This purchase order has a vendor bill, so its lines can't be changed here. To change lines, void the bill (if it has a payment, void that first), edit, then enter the bill again. To fix only a cost, an admin can use Correct Unit Cost"],
  [/^PREPAY_BALANCE_SERVER_ONLY\b/i,
   'A prepay balance changes only through prepayments and payments'],
  [/^RETURN_NOT_FOUND\b/i,
   'This return could not be found'],
  [/^RETURN_CREDIT_UNIT_MISMATCH\b/i,
   'The returned item unit does not match its original sale. Review the return before retrying'],
  [/^RETURN_CREDIT_INVENTORY_UNIT_MISMATCH\b/i,
   "This return's stock unit does not match the warehouse inventory unit. Review the product and return units before retrying"],
  [/^RETURN_CREDIT_UNLINKED_COST_LINE\b/i,
   'An existing credit cannot be matched safely to this return. Review the credit memo before retrying'],
  [/^RETURN_CREDIT_SOURCE_RECOGNITION_REQUIRED\b/i,
   'Void or unapply the related return credit before moving this sale invoice out of a recognized status or deleting it'],
  [/^RETURN_CREDIT_SOURCE_POST_REQUIRES_REISSUE\b/i,
   'This invoice cannot be posted because an earlier return credit was issued before enough product was invoiced. Void or unapply that credit, post this invoice, then reissue the credit'],
  [/^RETURN_CREDIT_HEADER_IMMUTABLE\b/i,
   'Use Void on the return credit memo before changing or deleting it'],
  [/^RETURN_CREDIT_PARENT_IMMUTABLE\b/i,
   'Void or unapply the return credit before deleting its return record'],
  [/^RETURN_CREDIT_LINE_TOTAL_MISMATCH\b/i,
   'The return credit lines did not match the credit total, so no changes were saved'],
  [/^RETURN_CREDIT_CUTOVER_IN_PROGRESS\b/i,
   'Return credits are briefly paused while an accounting update finishes. Retry in a moment'],
  [/^ORDER_INVOICE_TERMINAL\b/i,
   'This order invoice is already final and cannot be changed'],
  [/^BILL_SPLIT_FROZEN\b/,
   "Nothing was changed. A delivery on this sale is complete and invoiced, so its bill split is locked. Void that delivery's invoices to change the split. Unpost a posted group first, so the sale keeps its commission"],
  [/^BILL_SPLIT_HAS_DRAFT\b/,
   "Nothing was changed. A draft invoice bills this sale to one customer. Remove that draft to change the bill split"],
  [/^BILL_SPLIT_LINES_LOCKED\b/,
   "Nothing was saved. A Bill Split invoice's product lines follow the split. Void the group to change them; charges can still be added"],
  [/^ORDER_HAS_BILL_SPLIT\b/,
   "Nothing was billed. This sale has a bill split, so it is billed per payer. Refresh the page, then choose Create Invoice on the delivery"],
  [/^ORDER_ITEM_SHARES_OVER_100\b/,
   "Nothing was changed. A line's shares can't total more than 100%"],
  [/^BILL_SPLIT_GROUP_DELETE_PARTIAL\b/,
   "Nothing was deleted. A Bill Split group's drafts go together: select every payer's draft to delete them"],
  [/^STANDING_DISCOUNT_SPLIT_LOCKED\b/,
   "Nothing was changed. This draft can't be edited (it's part of a field split, or a Bill Split payer's draft with a product line that has no quantity), so its discount can't change. Void the group and redraft it"],
  [/^BILLING_M4_OFF\b/,
   "Nothing was changed. Sales tax and standing discounts aren't switched on yet; they turn on with commission"],
  [/^ORDER_REP_ADMIN_ONLY\b/,
   "Nothing was changed. Only an admin can change a sale's rep"],
  [/^ORDER_REP_NOT_A_REP\b/,
   'Nothing was changed. Pick an active sales rep, or no rep'],
  [/^ORDER_REP_BILLED\b/,
   "Nothing was changed. This sale is already billed, so its rep can't change. Void and reissue its invoices to change it"],
  [/^ORDER_REP_DRAFTS_OPEN\b/,
   "Nothing was changed. Void this sale's draft invoices first, then change the rep"],
  [/^ORDER_REP_STALE\b/,
   'Nothing was changed. This sale changed since you opened it. Reload it, then change the rep'],
  [/^ORDER_REP_NOT_FOUND\b/,
   "Nothing was changed. That sale no longer exists. Refresh the page"],
  [/^ORDER_REP_ORDER_CLOSED\b/,
   "Nothing was changed. A cancelled or voided sale can't change its rep"],
  [/^BILL_SPLIT_SLIVER_LOCKED\b/,
   "Nothing was saved. This payer's draft has a product line with no quantity, so it can't be edited. Post it as drafted, or void the group"],
  [/^BILL_SPLIT_CUSTOMER_INACTIVE\b/,
   "Nothing was changed. This customer is inactive, so they can't be added to a bill split. Reactivate them first"],
  [/^GROUP_UNPOST_REQUIRED\b/,
   "Nothing was unposted. This invoice is part of a split group, so the whole group unposts together. Refresh the page and try again"],
  [/^BILL_SPLIT_QUANTITY_TOO_SMALL\b/,
   "Nothing was billed. A payer's share of a product is under 0.0001 of a unit. Change the bill split so each payer gets at least 0.0001"],
  [/^BILL_SPLIT_QUANTITY_TOO_FINE\b/,
   "Nothing was billed. A delivered amount has more than 4 decimal places, which an invoice line can't hold. Correct it with Fix Delivery, then choose Create Invoice"],
  [/^RETURN_QUANTITY_TOO_FINE\b/,
   "Nothing was returned. A return holds 2 decimal places. Enter a quantity like 0.70"],
  [/^PRICING_INCOMPLETE: price the order before its Bill Split\b/,
   "Nothing was billed. This sale still needs prices. Price it, then choose Create Invoice on the delivery"],
  [/^SPLIT_INVOICE_PROVENANCE_IMMUTABLE\b/,
   "Nothing was changed. This split invoice is locked to its group. Void the group and create a replacement"],
  [/^ORDER_SHARES_OVER_100\b/,
   "Nothing was changed. The bill split can't total more than 100%"],
  [/^ORDER_SHARES_ORDER_IMMUTABLE\b/,
   "Nothing was changed. A bill split row can't move to another order"],
  [/^ORDER_ITEM_SHARES_BUSY\b/,
   "Nothing was changed. A delivery on this sale is being completed. Try again in a moment"],
  [/^ORDER_ITEM_SHARES_LINE_MOVED\b/,
   "Nothing was changed. This line moved to another order. Refresh the page and try again"],
  [/^ORDER_ITEM_SHARES_LINE_MOVE\b/,
   "Nothing was changed. This line has its own bill split. Remove its shares before moving it to another order"],
  [/^ORDER_ITEM_SHARES_LINE_IMMUTABLE\b/,
   "Nothing was changed. A line share can't move to another line"],
  [/^BILL_SPLIT_NOTHING_TO_BILL\b/,
   "Nothing was billed. This delivery has no delivered quantity"],
  // create_invoice_for_unbilled_delivery (A4, 20270311010000).
  [/^UNBILLED_SCOPE_CHANGED\b/,
   "Nothing was billed. This delivery's billing changed since the page loaded. Reload the page and check again"],
  [/^UNBILLED_REST_LINE_AMBIGUOUS\b/,
   "Nothing was billed. An invoice line for this product has no order line, and the order has the product on more than one order line at different prices. Link the line to its order line first"],
  [/^BILL_SPLIT_REST_NOT_SUPPORTED\b/,
   "Nothing was billed. This delivery is billed per payer. Void its Bill Split invoices, then Create Invoice bills it again in full"],
  // create_invoice_from_order refuses an order split across fields (20261022021000): it is billed
  // per field owner. The page offers that path once it sees the order's field allocations.
  [/^ORDER_HAS_FIELD_SPLIT\b/,
   "Nothing was billed. This order's lines are split across fields, so it is billed by field. Refresh the page, then choose Create Invoice again"],
  [/^ORDER_INVOICE_EXCEEDS_DELIVERED\b/,
   'Nothing was changed. Product quantities across all invoices for this order cannot exceed completed deliveries. Refresh the invoice and bill only delivered goods. Record advance payments as prepay'],
  // create_invoice_from_order (20270106100000, KI-76): a line with no unit can't be billed or credited.
  [/^ORDER_LINE_UNIT_MISSING\b/,
   'Nothing was billed. A line on this order has no unit. Set each line\'s unit on the order before billing it'],
  // Posting (20270106100000, KI-76): a sale line still has no unit, so it could never be credited.
  [/^INVOICE_LINE_UNIT_MISSING\b/,
   'Nothing was posted. A line on this invoice has no unit. Set the unit on the product, save the draft invoice, then post it again'],
  [/^ORDER_INVOICE_LINE_INVALID\b/,
   'Nothing was changed. This order invoice has an incomplete or invalid line. Each sale line needs a product and nonnegative quantity; each non-product line needs a charge type. Remove and re-add an incomplete line'],
  // cancel_delivery / batch cancel (20261102140000): a completed delivery is undone only by an admin's void.
  [/^DELIVERY_COMPLETED_USE_VOID\b/,
   'Nothing was changed. This delivery is already completed, so it cannot be cancelled. An admin can void it instead'],
  // enforce_delivery_void_needs_invoice_void: a delivery with an active posted invoice cannot be voided or cancelled
  [/^DELIVERY_HAS_POSTED_INVOICE\b/,
   'Nothing was changed. This delivery, or its order, has an active invoice that is posted, paid, overdue or reversed (unposted). Void that invoice first, then void or cancel the delivery. For a completed delivery, an admin can use Fix Delivery to do both at once'],
  // fix_delivery (20261106150000): the server re-checks the preview and refuses if anything changed.
  [/^FIX_DELIVERY_REFUSED\b/,
   'Nothing was changed. Something on this delivery now blocks a fix. The reasons are shown on the Fix Delivery screen'],
  [/^FIX_DELIVERY_PREVIEW_STALE\b/,
   'Nothing was changed. This delivery, its invoices or the order\'s drafts changed while you were looking. Check the updated plan and try again'],
  // create_followup_delivery (20270419200200): every pending remainder is stale, or the order is cancelled/voided.
  [/^NO_PENDING_REMAINDERS\b/,
   'Nothing was scheduled. None of these remainders can be scheduled right now: the order no longer owes them, another open delivery already carries them, or the order is cancelled or voided. Refresh Delivery Remainders and check the order\'s other deliveries'],
  [/^DELIVERY_ORDER_BUSY_RETRY\b/,
   'Nothing was changed. This order is being updated elsewhere. Wait a moment and retry'],
  // void_delivery (20261107120000, KI-102): voiding the order already put this delivery's stock back.
  [/^ORDER_VOIDED_DELIVERY_LOCKED\b/,
   'Nothing was changed. This delivery\'s order is voided, which already put its stock back, so the delivery cannot be voided too. Fix its invoice from the invoice page if needed'],
  // guard_invoice_terminal_order: an invoice made from an order must be for that order's customer
  // (since 20261021150000 a governed field split may bill another owner; KNOWN_ISSUES.md 2026-10-22).
  [/^INVOICE_ORDER_CUSTOMER_LINEAGE_INVALID\b/,
   "Nothing was billed. An invoice made from an order can only be for that order's customer, and this one would bill someone else. Ask an admin to review the order's field split"],
  // void_order refuses rather than erase money already recorded on the order's draft invoice.
  [/^ORDER_VOID_DRAFT_HAS_APPLIED_MONEY\b/,
   'Nothing was changed. This order\'s draft invoice already has a payment, prepay, write-off or credit recorded. Reverse that first, then void the order'],
  [/^ORDER_LIFECYCLE_BUSY_RETRY\b/i,
   'This order is being updated elsewhere. Wait a moment and retry'],
  [/^RETURN_CREDIT_LEDGER_IMMUTABLE\b/i,
   'Void or unapply the return credit before changing its source or cost lines'],
  [/^RETURN_CREDIT_ISOLATION_UNSUPPORTED\b/i,
   'This return credit could not be serialized safely. Retry the operation'],
  [/^RETURN_CREDIT_HEADER_RESULT_INVALID\b/i,
   'The return credit could not be completed safely. Retry the operation'],
  [/^RETURN_CREDIT_SOURCE_CONCURRENT\b/i,
   'A related invoice or return credit is being changed elsewhere. Wait a moment and try again'],
  [/^RETURN_CREDIT_VOID_RELEASE_FAILED\b/i,
   'The return credit could not be voided safely, so no changes were saved. Refresh and try again; contact support if it repeats'],
  [/^RETURN_CREDIT_UNAPPLY_RELEASE_FAILED\b/i,
   'The return credit could not be unapplied safely, so no changes were saved. Refresh and try again; contact support if it repeats'],
  [/^RETURN_CREDIT_COGS_LEDGER_MISSING\b/i,
   'An existing return credit is missing its protected cost source. Void or unapply it and contact support before retrying'],
  [/^RETURN_CREDIT_REVERSAL_EXCEEDS_RECOGNIZED\b/i,
   'This return would reverse more product cost than the related sales invoices recorded. No changes were saved; review the source invoices and earlier return credits'],
  // Sales tax box (billing plan M4a, 20270109100200).
  [/^SALES_TAX_NOT_ALLOWED\b/i,
   "Only an admin or the sale's own rep can turn sales tax on or off for this sale. No changes were saved"],
  [/^SALES_TAX_RATE_MISSING\b/i, 'Set the sales tax rate in Settings first. No changes were saved'],
  [/^SALES_TAX_STALE\b/i, "This draft's sales tax is out of date. Save it again, then post"],
  [/^SALES_TAX_BOX_MISMATCH\b/i,
   "This draft's sales tax doesn't match its sale's Sales tax box. Switch the box over and back, ending at the setting you want, to re-apply it to the sale's drafts (a split draft that can't be edited: set the box back to match it, or void and redraft its group), then post"],
  [/^SALES_TAX_ORDER_CLOSED\b/i, "This sale is cancelled or voided, so its sales tax can't change"],
  // Split-billed orders (20261021155000): each payer returns only what its own invoices billed.
  [/^RETURN_QUANTITY_EXCEEDS_BILLED_SHARE\b/i,
   'This customer can return only the quantity billed to them on posted invoices (a split share or a discounted sale), less their other open returns. No changes were saved'],
  [/^RETURN_SPLIT_SHARE_NOT_BILLED\b/i,
   'This customer has no posted invoice for this product on the order (a split share or a discounted sale), so it cannot be returned. If their invoice for it is still a draft, post it first. No changes were saved'],
  [/^RETURN_CREDIT_EXCEEDS_BILLED_SHARE\b/i,
   "This return would credit more than this customer was billed for the product. Check the customer's invoice and earlier returns. No changes were saved"],
  [/^RETURN_SPLIT_INVOICE_NOT_VISIBLE\b/i,
   "You cannot view one of this customer's invoices on this order, so you cannot start or price their return. Ask an admin to do it. No changes were saved"],
  [/^RETURN_OLDER_RETURN_AT_ORDER_PRICE\b/i,
   "An older return of this product for this customer was priced the old way and has not been credited yet. Credit or cancel that return first, then create this one. No changes were saved"],
  [/^RETURN_UNITS_ON_DRAFT\b/i,
   "Some of the returned units are still on a draft invoice for this sale. Post that invoice first, then create, receive or credit the return. No changes were saved"],
  [/^RETURN_INVOICE_LINE_NOT_ON_SALE\b/i,
   "The invoice line picked for this return is not a posted line of this product for this customer on this sale. Pick a line from this sale's posted invoices. No changes were saved"],
  [/^RETURN_QUANTITY_EXCEEDS_INVOICE_LINE\b/i,
   "The invoice line picked for this return has fewer units left to return. Lower the quantity or leave the line unpicked. No changes were saved"],
  [/^RETURN_CREDIT_BY_HAND\b/i,
   "These returned units were billed at $0, or what was billed for them is already credited, so the app cannot credit them automatically. Credit this return by hand. No changes were saved"],
  [/^RETURN_NOTHING_TO_CREDIT\b/i,
   "None of these returned units was billed, so there is nothing to credit. The return is complete once it is received. No changes were saved"],
  [/^RETURN_SOURCE_LINE_CHANGED\b/i,
   "An invoice line this return is credited from has changed (it was voided, or another return was credited from it). Cancel this return and create it again. No changes were saved"],
  [/^RETURN_REPRICE_MIXED_RATES\b/i,
   "This product was billed at more than one price on this sale, so this return can't be priced automatically. Credit it by hand from the right invoice line. No changes were saved"],
  [/^RETURN_UNITS_NOT_INVOICED\b/i,
   "Some of the returned units are not on any invoice of this sale yet, and the sale has sales tax or a discount, so their credit can't be priced. Invoice those units first, then receive or credit the return. No changes were saved"],
  [/^RETURN_REPRICE_OTHER_RETURN_PENDING\b/i,
   "Another open return of this product for this customer still has the price from before the sale's tax or discount changed. Cancel that return, finish this one, then create the other return again. No changes were saved"],
  [/^RETURN_SPLIT_SHARE_REPRICED\b/i,
   "An earlier return of this product was cancelled or rejected after this one was made, so this return's credit is out of date. Cancel this return and create it again to price it correctly. No changes were saved"],
  [/^RETURN_SPLIT_CREDIT_UNBACKED\b/i,
   "This return credit could not be matched to the customer's own split invoice line, so no credit was issued. Check that the split invoice is still posted"],
  [/^RETURN_ORDER_CUSTOMER_MISMATCH\b/i,
   'This customer was not billed on that order. Pick the order\'s customer, or a payer billed on the order\'s posted split invoice'],
  [/invoice_items_return_credit_source_item_fk/i,
   'This source invoice line is retained as return-credit accounting history and cannot be deleted or re-saved. Keep the source invoice unchanged, or permanently delete the already-voided credit memo before editing it'],
  // Two writers added the same order line to one delivery at once (20270126110000, KI-161).
  [/delivery_items_one_line_per_order_line/i,
   'Nothing was saved. This order line is already on the delivery'],
  [/duplicate key value violates unique constraint "[^"]+"/i,
   'A record with this information already exists'],
  [/violates foreign key constraint "job_payer_program_links_saved_split_fk"/i,
   'Nothing was saved. Ask the rep responsible for this job or an admin to remove the paying farm’s plan link before removing that farm from the split'],
  [/violates foreign key constraint "[^"]+"/i,
   'This record references data that does not exist or has been removed'],
  [/violates check constraint "[^"]+"/i,
   'The provided value is not valid'],
  [/null value in column "[^"]+" of relation "[^"]+"/i,
   'A required field is missing'],
  [/value too long for type character varying\(\d+\)/i,
   'The provided value is too long'],
  // #2156: a blank quantity or amount reaches Postgres as '' and fails the numeric cast (22P02).
  [/invalid input syntax for type numeric: ""/i,
   'Nothing was saved. A quantity or amount was left blank; enter a number and try again'],
  [/invalid input syntax for type [^:]+:/i,
   'Invalid input format'],
  [/relation "[^"]+" does not exist/i,
   'An internal error occurred. Please try again.'],
  [/function [^\s]+\([^)]*\) does not exist/i,
   'An internal error occurred. Please try again.'],
  // PostgreSQL writes these identifiers UNQUOTED — `permission denied for table
  // orders`, not `... for table "orders"`. The original pattern here required
  // quotes, so every real permission error passed straight through this function
  // and the table/function/schema name was shown to the operator. That was a live
  // disclosure for every caller of sanitizeError, not only the ones added in the
  // 2026-09-02 sweep; those merely lost the canned-literal accident that had been
  // hiding it. The repo's own fixtures already used the real unquoted form
  // (criticalAction.test.ts, applicatorSheetPrintData.test.ts,
  // previousApplications.test.ts) — only this module's own test used the quoted
  // form, so the pattern was written against the test's fiction rather than
  // against what the database emits.
  //
  // Match the REGION (`permission denied for <anything>`) rather than enumerating
  // object types: Postgres has many (table, view, materialized view, foreign
  // table, sequence, function, procedure, schema, database, large object, ...) and
  // an enumeration silently reopens the hole for whichever one is missing. A bare
  // `permission denied` with no `for <object>` is left alone, so a hand-written
  // RAISE EXCEPTION like 'Permission denied to edit this order' still reaches the
  // operator intact.
  [/permission denied for \S/i,
   'You do not have permission to perform this action'],
  [/^new row violates row-level security policy (?:\(USING expression\) )?for table "(?:customers|customer_addresses|customer_contacts)"$/,
   'You do not have permission to save these customer changes'],
  // PostgREST schema-cache misses name the function, table, column or
  // relationship it could not resolve — e.g. `Could not find the function
  // public.save_job(p_a, p_b) in the schema cache`. Same region approach.
  [/could not find .+ in the schema cache/i,
   'An internal error occurred. Please try again.'],
];

// The exact reasons 20261010120000 (and 20261108160000, typed charge lines) write after `DELIVERY_INVOICE_EXCEEDS_DELIVERED: `.
const DOC_NUMBER = String.raw`[A-Za-z0-9][A-Za-z0-9-]{0,40}`;
const QUANTITY = String.raw`\d{1,12}(?:\.\d{1,8})?`;
const DELIVERY_CAP_REASONS: Array<{ shape: RegExp; labelGroup?: number }> = [
  { shape: new RegExp(`^invoice ${DOC_NUMBER} bills ${QUANTITY} of (.{1,120}), but delivery ${DOC_NUMBER} allows ${QUANTITY}$`), labelGroup: 1 },
  { shape: new RegExp(`^invoice ${DOC_NUMBER} bills (.{1,120}) from an order line delivery ${DOC_NUMBER} did not carry$`), labelGroup: 1 },
  { shape: new RegExp(`^invoice ${DOC_NUMBER} has a line with no product and no charge type, or a negative quantity; a delivery invoice bills the products delivery ${DOC_NUMBER} delivered, plus typed charges \\(freight, application fee, service, other\\)$`) },
  { shape: new RegExp(`^invoice ${DOC_NUMBER} cannot be posted before delivery ${DOC_NUMBER} is completed$`) },
  { shape: new RegExp(`^invoice ${DOC_NUMBER} names a delivery that does not exist$`) },
];

/** The delivery-cap reason when it is one of the known shapes and its product label is plain text; else null. */
function deliveryCapReason(message: string): string | null {
  const reason = /^DELIVERY_INVOICE_EXCEEDS_DELIVERED:\s*(.+?)\s*$/.exec(message)?.[1];
  if (!reason) return null;
  for (const { shape, labelGroup } of DELIVERY_CAP_REASONS) {
    const match = shape.exec(reason);
    if (!match) continue;
    const label = labelGroup ? match[labelGroup] : '';
    const hasControl = [...label].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
    const unsafe = /[<>]|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|relation "|column "|constraint "|table "/i;
    return hasControl || unsafe.test(label) ? null : reason;
  }
  return null;
}

/** create/post_commission_payment refused: payouts are off until M16 (20270309010000); nothing was created or paid. */
export function isCommissionPayoutsOff(error: unknown): boolean {
  const message = typeof error === 'string' ? error : (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && /^COMMISSION_PAYOUTS_OFF_UNTIL_M16\b/.test(message);
}

export function sanitizeError(error: unknown): string {
  if (!error) return 'An unexpected error occurred';

  // Handle Error instances, plain objects with .message (PostgrestError from Supabase), and strings
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null && 'message' in error && typeof (error as Record<string, unknown>).message === 'string'
        ? (error as Record<string, unknown>).message as string
        : 'An unexpected error occurred';

  // 20270418150000: a task with a recorded callback outcome keeps its customer or quote.
  if (/^CALLBACK_SOURCE_TASK_LOCKED(?::|$)/.test(message)) {
    return "Nothing was saved. A callback outcome is recorded on this task, so its customer can't change. Make a new task instead.";
  }
  if (/^PRODUCT_INACTIVE(?::|$)/.test(message)) {
    return message.slice('PRODUCT_INACTIVE'.length).replace(/^:\s*/, '').trim()
      || 'This product is turned off. Ask an admin to reactivate it.';
  }
  // #3211: the database refuses a label maximum unit the rate check cannot read; its text names the unit and the fix.
  if (/^PRODUCT_LABEL_MAX_UNIT_UNREADABLE:/.test(message)) return `Nothing was saved. ${message.slice(message.indexOf(':') + 1).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim()}`;
  if (/^BRAND_(?:DOCUMENT_)?CHANGED:/.test(message)) return 'This brand or link changed. Review it and try again.';
  if (/^BRAND_DOCUMENT_(?:URL_INVALID|URL_BLOCKED|REASON_REQUIRED|GROUP_CONFLICT|MOVE_CONFLICT|IDENTITY_CHANGED):/.test(message)) {
    return message.slice(message.indexOf(':') + 1).replace(/\p{Cc}+/gu, ' ').trim();
  }
  if (message === 'BRAND_DOCUMENT_INVALID') return 'Check the document link, state and expiration date, then try again.';
  if (/^PRODUCT_DEACTIVATION_BLOCKED(?::|$)/.test(message)) {
    return message.slice('PRODUCT_DEACTIVATION_BLOCKED'.length).replace(/^:\s*/, '').trim()
      || 'This product cannot be turned off while required work is open. Review its blockers.';
  }
  // KI-148 (20270128140000): the server names the customer and what is still open.
  if (/^CUSTOMER_HAS_OPEN_WORK(?::|$)/.test(message)) {
    // The farm name is typed by users: drop text-direction controls so it cannot reorder the sentence.
    const detail = message.slice('CUSTOMER_HAS_OPEN_WORK'.length).replace(/^:\s*/, '')
      .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').trim();
    return detail ? `${detail.charAt(0).toUpperCase()}${detail.slice(1)}.`
      : 'This customer still has open work (orders, deliveries, holds, quotes, invoices, spray jobs, returns or prepay money). Finish, bill or settle it before deactivating it.';
  }
  // M9 (20270301180000): a refund or returned check the records behind it can't prove; the office records it by hand.
  const handCheck = /^RECORD_NEEDS_HAND_CHECK:\s*([A-Z_]+)/.exec(message)?.[1];
  if (handCheck) {
    return `Nothing was saved. The records this touches don't agree (${handCheck}), so this has to be recorded by hand.${/BALANCE|DRIFT/.test(handCheck) ? " Month-End's prepay check shows the customer's stored and credit totals." : ''}`;
  }
  // M9: the server's sentence after the token says what is wrong and what to do.
  const m9 = /^(?:CHECK_PREPAY_REFUNDED|CHECK_ALREADY_RETURNED|PREPAY_REFUND_EXCEEDS_AVAILABLE|RETURNED_BEFORE_RECEIVED|RETURNED_DATE_IN_FUTURE|PAID_ON_IN_FUTURE|NOT_A_CHECK_PAYMENT|PAYMENT_VOIDED|PAYMENT_UNDATED|RETURN_INVOICE_NOT_OPEN|NOTHING_TO_RETURN|PAYMENT_RETURNED|PAYMENT_PREPAY_REFUNDED|INVOICE_HAS_RETURNED_PAYMENT|PREPAY_CREDIT_HAS_REVERSALS|REFUND_DRAW_INCOMPLETE|REFUND_DUPLICATE_REFERENCE|CREDIT_NOT_FOUND):\s*(.+)$/s.exec(message)?.[1];
  if (m9) {
    const detail = m9.split('\n')[0].replace(/;?\s*nothing was saved\.?\s*$/i, '').trim();
    return `Nothing was saved. ${detail.charAt(0).toUpperCase()}${detail.slice(1)}${/[.!?]$/.test(detail) ? '' : '.'}`;
  }
  // 20270226150000 (Sol round 1 MED): Create Invoice on a job deleted since the screen opened.
  if (/^JOB_DELETED(?::|$)/.test(message)) {
    return "This job was deleted, so it can't be invoiced. Nothing was invoiced.";
  }
  // 20270226150000: Create Invoice on a spray job names the chemical it can't invoice and why (never the cost).
  const jobLine = /^(JOB_LINE_(?:BELOW_COST|UNIT_UNCONVERTIBLE|COST_MISSING|ROUNDING|QUANTITY_INVALID|PRICE_NOT_WHOLE_CENTS)|JOB_FIELD_NO_BILLING_SPLIT|JOB_INVOICED_LOCKED|JOB_COMPLETED_CHEMICALS_LOCKED)(?::|$)/.exec(message)?.[1];
  if (jobLine) {
    // Product names and units are typed by users: fold line breaks and drop text-direction and invisible characters so they cannot split or reorder the sentence.
    return message.slice(jobLine.length).replace(/^:\s*/, '')
      .replace(/\p{Cc}+/gu, ' ').replace(/[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '').replace(/\s+/g, ' ').trim()
      || (jobLine === 'JOB_LINE_BELOW_COST'
        ? 'A chemical on this job is priced below its cost. Nothing was invoiced; its price must be corrected before this job can be invoiced.'
        : "A chemical on this job can't be invoiced as recorded. Nothing was invoiced; check its quantity, unit and cost.");
  }
  // B7 (20270420170000): the Send check and the rollover close name the product, section or open work and what to do.
  // KI-193 (20270427160400): so does the first-send check.
  const rollover = /^(ROLLOVER_(?:ALREADY_ROLLED|SOURCE_CHANGED|FIRM_NEEDS_DATE|SOURCE_HAS_OPEN_WORK|CLOSE_NOT_SENT|SOURCE_NOT_OPEN|CLOSE_NOT_ROLLED|SOURCE_NOT_SENT|RESTORE_REFUSED|SEASON_REQUIRED)|QUOTE_FIRST_SEND_NOT_READY):\s*(.+)$/s.exec(message)?.[2];
  if (rollover) {
    // Product and section names are typed by users: fold line breaks and drop direction and invisible characters.
    const text = rollover.replace(/\p{Cc}+/gu, ' ').replace(/[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
  // #2063 (20270224130000): the server names only invoices the caller may read and what to do; keep it whole.
  if (/^BLEND_TICKET_ALREADY_BILLED:/.test(message)) {
    return message.slice('BLEND_TICKET_ALREADY_BILLED:'.length)
      .replace(/[؜‎‏‪-‮⁦-⁩]/g, '').trim();
  }
  // Rate lock (20261107060000), product parents (20261108120000), tote fill (20261117130000) and weights (20261207100000), chemistry (20261209100000), crop + timing choices (20261229120000): the server text after the token is the operator's answer.
  const rateRefusal = message.match(/^(?:PRODUCT_RATES_LOCKED|PRODUCT_RATES_STALE|PRODUCT_RATE_INVALID|PRODUCT_RATE_DUPLICATE_PRODUCT|PRODUCT_RATE_LOCK_UNCHANGED|PRODUCT_RATE_CORRECTION_NO_CHANGE|PRODUCT_RATE_UNIT_INVALID|PRODUCT_RATES_NOT_LOCKED|PRODUCT_RATE_PREVIEW_CHANGED|PRODUCT_RATES_READ_ONLY_IN_PRICE_WORKBOOK|REASON_TOO_LONG|PRODUCT_PARENT_[A-Z_]+|WORKBOOK_(?:WEIGHTS|INGREDIENTS)_REFUSED|WORKBOOK_NOTHING_TO_SAVE|TOTE_FILL_[A-Z_]+|PRODUCT_WEIGHT_[A-Z_]+|CHEMISTRY_[A-Z_]+|INGREDIENT_[A-Z_]+|COST_REFERENCE_[A-Z_]+|USE_TIMING_[A-Z_]+|REASON_REQUIRED|EVIDENCE_REQUIRED|EVIDENCE_TOO_LONG):\s*(.+)$/s)?.[1];
  if (rateRefusal) {
    const detail = rateRefusal.replace(/^nothing was saved\.\s*/i, '');
    return `Nothing was saved. ${detail.charAt(0).toUpperCase()}${detail.slice(1)}`;
  }
  // Setup save and import (20261107080000, 20261107130000): a table check refused one product; name it, then explain the check.
  const refusedRow = message.match(/^PRODUCT_SETUP_ROW_REFUSED:\s*(.+?):\s+(.+)$/s);
  if (refusedRow) return `Nothing was saved. ${refusedRow[1]}: ${sanitizeError(refusedRow[2]).replace(/^Nothing was saved\.\s*/, '')}`;
  const setupRefusal = message.match(/^(?:PRODUCT_SETUP_STALE|PRODUCT_SETUP_INVALID|PRODUCT_SETUP_DUPLICATE_PRODUCT|PRODUCT_SETUP_ROW_SHAPE_INVALID|PRODUCT_SETUP_DUPLICATE|PRODUCT_SETUP_ROWS_REQUIRED):\s*(.+)$/s)?.[1];
  if (setupRefusal && !CONSTRAINT_PATTERNS.some(([pattern]) => pattern.test(message))) {
    return `Nothing was saved. ${setupRefusal.charAt(0).toUpperCase()}${setupRefusal.slice(1)}`;
  }
  // Grower-share line too small to record (20270120150000, Mason 2026-11-17): the server text names the product.
  // A rep's per-acre price below the chemicals' cost (20270201180000, Mason 2026-11-20): the server text says what to do.
  const growerShareRounding = message.match(/^FIELD_APP_GROWER_SHARE_(?:ROUNDING|BELOW_COST):\s*(.+)$/s)?.[1];
  if (growerShareRounding) {
    return `Nothing was saved. ${growerShareRounding.charAt(0).toUpperCase()}${growerShareRounding.slice(1)}`;
  }
  if (/^PRODUCT_ACTIVE_REVIEW_STALE(?::|$)/.test(message)) {
    return 'Product details changed since the review. Review the selection again.';
  }

  const returnStatus = message.match(/^RETURN_NOT_APPROVED:([a-z_]+)$/i)?.[1];
  if (returnStatus) {
    const statusLabel = returnStatus.replace(/_/g, ' ');
    if (returnStatus === 'requested') {
      return `This return must be approved before it can be received (current status: ${statusLabel})`;
    }
    if (returnStatus === 'received') return 'This return is already received';
    return `This return is ${statusLabel} and cannot be received`;
  }
  if (/^RETURN_NOT_APPROVED\b/i.test(message)) {
    return 'This return must be approved before it can be received';
  }

  // Filed-season refusals reach the GENERIC editor too: a job- or blend-built field invoice stays
  // on InvoiceDetail (the per-acre redirect needs BOTH job_id and blend_ticket_id null), and that
  // page reports save errors through sanitizeError. FieldApplicationInvoice maps these tokens in
  // its own fieldAppError, which is why only the generic editor showed the raw token prefix.
  // Keep the server's season and allowed-date-range text after the colon and strip only the
  // token -- that text is the operator's answer, and it carries no schema identifiers.
  // (CodeRabbit on PR #786.)
  // The server reports the FIRST conflicting group member, which can be a sibling rather than the
  // invoice being edited, so its season is shown as the conflicting invoice's, never as "this
  // invoice". Any other detail shape falls through to the generic sentence below. (CodeRabbit on #832.)
  const seasonDateDetail = message.match(
    /^INVOICE_SEASON_DATE_CHANGE_NOT_ALLOWED:\s*this invoice is filed in season (\d+), so its transaction date must stay between (\S+) and (\S+)\s*$/s,
  );
  if (seasonDateDetail) {
    return 'No invoice was changed. This date conflicts with the filed season of this invoice or '
      + `another invoice in its split group. The conflicting invoice is filed in season ${seasonDateDetail[1]} `
      + `(${seasonDateDetail[2]} through ${seasonDateDetail[3]}). Keep the original transaction date; `
      + 'every group member must keep its filed season';
  }
  if (/^INVOICE_SEASON_DATE_CHANGE_NOT_ALLOWED(?::|$)/.test(message)) {
    return 'No invoice was changed. This date conflicts with the filed season of this invoice or '
      + 'another invoice in its split group. Keep the original transaction date; every group '
      + 'member must keep its filed season';
  }
  // The server text here names the invoice by id rather than by number, so it is not appended.
  if (/^INVOICE_FILED_SEASON_CHANGE_NOT_ALLOWED(?::|$)/.test(message)) {
    return 'No invoice was changed. The filed season of a field-application invoice cannot be changed';
  }
  // delivery_external_billings guard (20261007150000): the delivery, or a delivery on this order,
  // was already billed outside CRX (e.g. in Chem Man), so a CRX invoice would bill it twice.
  if (/^DELIVERY_BILLED_OUTSIDE_CRX(?::|$)/.test(message)) {
    return 'No invoice was created. This delivery (or a delivery on this order) was already billed '
      + 'outside CRX, so CRX will not bill it again';
  }
  if (/^BILLED_OUTSIDE_DELIVERY_ORDER_LOCKED(?::|$)/.test(message)) {
    return 'Nothing was changed. This delivery was billed outside CRX, so it cannot be moved to another order';
  }
  // Delivery-invoice cap (20261010120000): a delivery's invoice billed more than, or something other
  // than, what that delivery delivered. The server reason is shown only when it is exactly one of the
  // shapes the database writes, with plain document numbers, quantities and a product label that
  // carries no identifier; anything else gets the generic sentence.
  const deliveryCapDetail = deliveryCapReason(message);
  if (deliveryCapDetail?.includes(' has a line with no product and no charge type')) {
    return 'Nothing was changed. Every line on this invoice needs a product, or a charge type (freight, application fee, service or other), and no quantity can be negative'
      + ` (${deliveryCapDetail.split(' has a line')[0]})`;
  }
  if (deliveryCapDetail?.includes(' cannot be posted before delivery ')) {
    return `Nothing was posted. This invoice is for one delivery, so it can be posted only after that delivery is completed (${deliveryCapDetail})`;
  }
  if (deliveryCapDetail || /^DELIVERY_INVOICE_EXCEEDS_DELIVERED(?::|$)/.test(message)) {
    return 'Nothing was changed. This invoice is for one delivery, so it can bill only the products and '
      + 'quantities that delivery delivered'
      + (deliveryCapDetail ? ` (${deliveryCapDetail})` : '');
  }
  // 20261010120000: an order is billed either per delivery or by whole-order invoices, never both.
  if (/^ORDER_INVOICE_OVERLAPS_DELIVERY_INVOICE(?::|$)/.test(message)) {
    return message.includes('already billed per delivery')
      ? 'Nothing was saved. This order is already billed delivery by delivery, so a whole-order invoice would bill those goods twice. Invoice each remaining delivery instead'
      : 'Nothing was saved. This order already has a whole-order invoice, so a delivery invoice would bill those goods twice';
  }
  // Reviewed-version binding (20261022022000): the saved invoice changed after the screen loaded it.
  // The server sentence names the invoice by number and says what to do, so it is kept.
  const changedSinceLoaded = message.match(/^INVOICE_CHANGED_SINCE_LOADED:\s*(.+)$/s);
  if (changedSinceLoaded) return `Nothing was posted. ${changedSinceLoaded[1].trim()}`;
  if (/^INVOICE_CHANGED_SINCE_LOADED$/.test(message)) {
    return 'Nothing was posted. This invoice was changed after this screen loaded it. Reload it, check it, then post again.';
  }
  // job_chemicals trigger (20261022087000): a billable job line whose product states no price was sent at $0.
  // The server sentence names the product and says what to do, so it is kept.
  const chemPriceRequired = message.match(/^CHEM_PRICE_REQUIRED:\s*(.+)$/s);
  if (chemPriceRequired) return `Nothing was saved. ${chemPriceRequired[1].trim()}`;
  // Unit rules (20270121110000) and whole-item quantities (20270313003100): the server sentence names the unit and what to do, so it is kept.
  const unitRule = message.match(/^(?:LINE_UNIT_NOT_STOCK_UNIT|PRODUCT_UNIT_HAS_OPEN_LINES|PRODUCT_UNIT_HAS_STOCK|PRODUCT_UNIT_HAS_HISTORY|STOCK_ROW_UNIT_NOT_STOCK_UNIT|PRODUCT_STOCK_UNIT_UNKNOWN|QUOTE_RATE_UNIT_UNKNOWN|QUOTE_STOCK_UNIT_UNKNOWN|WHOLE_ITEMS_ONLY):\s*(.+)$/s);
  if (unitRule) return `Nothing was saved. ${unitRule[1].trim()}`;
  // Delivery lines match their order lines (20270126110000, KI-161) and fit what was ordered (F05,
  // 20270224100000): the server sentence says what is wrong.
  const deliveryLineRule = message.match(/^(?:DELIVERY_LINE_NOT_ON_ORDER|DELIVERY_LINE_PRODUCT_MISMATCH|DELIVERY_LINE_UNIT_MISMATCH|DELIVERY_LINE_DUPLICATE|DELIVERY_ORDER_LOCKED|DELIVERY_OVER_ORDER|ORDER_LINE_BELOW_DELIVERIES|ORDER_LINE_QUANTITY_NOT_FINITE|ORDER_LINE_CHECK_ISOLATION):\s*(.+)$/s);
  if (deliveryLineRule) return `Nothing was saved. ${deliveryLineRule[1].trim()}`;
  // Cancel Remaining (A3, 20270407110000): a Started load, or open commission shares that don't add to 100%. The server
  // sentence names the load and its driver (or the order) and says what to do, so it is kept.
  const cancelRemaining = message.match(/^(?:ORDER_LOAD_OUT|COMMISSION_SPLIT_INVALID): ((?:delivery|deliveries|the open commission shares on order) .+)$/s);
  if (cancelRemaining) {
    const sentence = cancelRemaining[1].trim();
    return `Nothing was changed. ${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`;
  }
  // New Delivery's older cross-load check (20260518010000): its text carries a raw line id, so say it in words.
  const overActive = message.match(/^ITEM_OVER_REMAINING_INCL_ACTIVE:.*? has (\S+) units on other active deliveries; only (\S+) available/s);
  if (overActive) {
    return `Nothing was saved. Other open deliveries for this order already hold ${overActive[1]} of this product, so only ${overActive[2]} more can be scheduled. Lower the quantity, or cancel or reduce another delivery for this order first.`;
  }
  // Partial completion figures (20270203120000, #1942), completing past the order (F05) and proof taken for another
  // load (20270309170000): the server sentence says what to do.
  const deliveryQuantities = message.match(/^(?:DELIVERY_QUANTITIES_(?:STALE|INVALID)|DELIVERY_EXCEEDS_ORDER|DELIVERY_NOTHING_DELIVERED|DELIVERY_LOAD_CHANGED|PAPER_TICKET_LOAD_CHANGED|LEFT_AT_SITE_LOAD_CHANGED):\s*(.+)$/s);
  if (deliveryQuantities) {
    // The server sentences start lowercase (they follow the token); start the second sentence with a capital,
    // unless it starts with a mixed-case product name such as "pH Plus" (Sol r5 LOW). DELIVERY_EXCEEDS_ORDER always
    // starts with the product name, kept exactly as written ("acme Plus": Sol r11 LOW on #2324).
    const sentence = deliveryQuantities[1].trim();
    const keepName = message.startsWith('DELIVERY_EXCEEDS_ORDER:');
    const capital = !keepName && /^[a-z](?![A-Z])/.test(sentence) ? sentence.charAt(0).toUpperCase() : sentence.charAt(0);
    return `The delivery was not completed. ${capital}${sentence.slice(1)}`;
  }
  // Stock-count guards (20270119130000, KI-160): the server sentence names the count and what to do.
  const countRule = message.match(/^(?:CYCLE_COUNT_ROW_ALREADY_OPEN|CYCLE_COUNT_ROW_WRONG_PLACE|CYCLE_COUNT_REOPEN_FORBIDDEN|CYCLE_COUNT_REVERSE_BLOCKED|CYCLE_COUNT_QTY_INVALID):\s*(.+)$/s);
  if (countRule) return `Nothing was saved. ${countRule[1].trim()}`;
  // Sale-line triggers (20261105190000, WP-PM-6b): the same rule on quote, order and tier-priced invoice lines.
  const salePriceMissing = message.match(/^(?:QUOTE|ORDER|INVOICE)_PRICE_MISSING:\s*(.+)$/s);
  if (salePriceMissing) return `Nothing was saved. ${salePriceMissing[1].trim()}`;
  // Customer receipt refusals (close_delivery_receipt, KI-25): plain words, no database code.
  if (/^DELIVERY_NOT_COMPLETED:.*receipt/s.test(message)) {
    return 'Nothing was sent. This delivery is not completed any more, so its receipt must not be sent.';
  }
  if (/^RECEIPT_HANDLED_ADMIN_ONLY(?::|$)/.test(message)) {
    return 'Nothing was changed. Only an admin can mark a customer receipt handled.';
  }
  if (/^DELIVERY_RECEIPT_CHANGED(?::|$)/.test(message)) {
    return 'Nothing was changed. This delivery\'s receipt was queued again since. Reload the page.';
  }
  if (/^INVOICE_POSTED_LOCKED(?::|$)/.test(message)) {
    return 'This invoice was posted, so its lines, billing shares and field locations cannot change. Unpost it first, then edit.';
  }
  if (/^INVOICE_GROUP_BUSY(?::|$)/.test(message)) {
    return 'This split invoice group is being posted or saved right now. Nothing was changed. Try again in a moment.';
  }
  if (/^INVOICE_VERSION_REQUIRED(?::|$)/.test(message)) {
    return 'Nothing was posted. This screen is out of date. Reload the page, then post again.';
  }
  if (/^ORDER_DELETED_(STATUS|LINES|DELIVERIES)_LOCKED(?::|$)/.test(message)) {
    return 'Nothing was changed. This order has been deleted, so it cannot be changed or restored';
  }

  for (const [pattern, replacement] of CONSTRAINT_PATTERNS) {
    if (pattern.test(message)) {
      return replacement;
    }
  }

  // Catch-all for messages that reference schema identifiers
  if (/relation "|column "|constraint "|table "/i.test(message)) {
    return 'An internal error occurred. Please try again.';
  }

  // Rate limit error from our custom ERRCODE
  if (message.includes('Rate limit exceeded')) {
    return 'Too many requests. Please wait a moment and try again.';
  }

  // Pass through safe messages (user-facing RPC RAISE EXCEPTION text)
  return message;
}
