## 2026-12-12 — Record only usable stock from suppliers

Mason chose Good for a planned partial delivery and Short when fewer usable goods arrive than expected. A shortage leaves the outstanding balance open. Notify admins with “Short Shipment Received” and the usable quantity received.

Use Good on each filled PO line, including re-entry after reversal. A split delivery can fill one order and leave another Short. When all allocations for a product fill, ask the receiver to select Good. The existing batch alert lists the Short lines and opens the first affected PO.

Set aside wrong, damaged and mixed goods. Use Create Task on the PO to report them separately. Keep existing receipt history and correct errors through reversal and re-entry where permitted. Complete all started lines. Show quantities by unit or a line count when units differ.

Check vendor bills against set-aside goods manually. Before any quantity is received, the billing limit is the full PO total, so a bill for an entirely set-aside shipment can pass without a warning. After any receipt, the limit is the lower of received value and the PO total. CRX asks for confirmation and a reason when active bills including the new bill exceed the limit by more than 5%, or when the limit is zero and the billed total is positive.
