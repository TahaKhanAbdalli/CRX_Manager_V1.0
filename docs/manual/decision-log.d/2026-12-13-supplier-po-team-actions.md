# Supplier PO team actions

On December 13, 2026, Mason confirmed in the supplier receiving review that any sales rep, admin or Office worker may submit a supplier PO draft or cancel an eligible supplier PO, including an order created by someone else. Existing protections for received goods, closed orders and active bills continue to apply. The signed-in person performing the action remains the recorded actor.

This decision concerns submission and cancellation only. It does not grant new cost, receiving, editing, import or deletion rights. Track Office support and separate-account proof in [#3608](https://github.com/croprxsolutions/CRX_Manager_V1.0/issues/3608). A local test on the staging code at 7ac90f6a77 confirmed that admins and sales reps could perform both actions on another rep’s order. Office could do neither. The decision does not change current access by itself.

Mason also chose to continue an already confirmed batch of cancellations if staff navigate away within the app. Warn them that leaving the screen does not stop the batch. This does not schedule background work after the app closes.
