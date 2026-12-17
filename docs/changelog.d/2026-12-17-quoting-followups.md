## 2026-12-17 - Quoting and crop program fixes after the hotfix (screens only, no database change)

Review follow-ups from #4130 and #4127.

- **Quotes:** a section's $/acre is left blank when a product's price was saved per an older stock unit (a price per quart on a product now stocked by the gallon). It showed a wrong figure, on the PDF too.
- **Quotes:** a section with a scheduled job stays locked when an older, cancelled job came from it too.
- **Customer and product boxes:** the first press of the down arrow lands on the first name in the list, not the second. Nothing is highlighted until then, and a typed search still highlights its first match.
- **Crop programs:** leaving the page with unsaved edits asks first. An older program whose sections were saved mixed together keeps its product order when only its name, description, crop or season changes.
