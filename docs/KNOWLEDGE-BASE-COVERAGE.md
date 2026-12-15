# Help center coverage

How far the MCP reaches into what Shopmonkey's help center describes. Checked on 2026-12-14 against the live help
center (support.shopmonkey.io: 356 articles, 14 categories, 51 sections; the old help.shopmonkey.io redirects there)
and the live API reference (shopmonkey.dev: 390 routes, matched by `npm run catalog:check`).

Two different things are covered:

- **The knowledge.** `search_help_center`, `get_help_article` and `list_help_center` read every one of the 356 articles
  live, so a connected Claude or ChatGPT answers from Shopmonkey's current text, not from memory. The 356 article ids
  are exactly the ones in the help center's public sitemap. 258 of them are also published in Spanish and in French
  (`language: "es"` or `"fr"`).
- **The actions.** Every route of the published API is reachable (see [CAPABILITIES.md](./CAPABILITIES.md)). Some
  features the help center describes have no route in that API at all; they are listed below as "web app only". The
  MCP can explain those, but someone has to do them in the Shopmonkey web app or mobile app.

| Mark | Meaning |
|------|---------|
| API | The feature's records and actions go through the MCP |
| Partly | The records are readable or writable; named steps of the feature exist only in the web app |
| Web app only | No route in the published API |
| Reference | Policy, training, plans or release notes: answered from the help center tools |

## By help center section

| Category / section | Articles | Mark | Through the MCP |
|---|---:|---|---|
| Features / Estimates and Invoices | 30 | Partly | Orders, services, labor, parts, fees, subcontracts, tires, canned services, authorizations, pricing, PDF, files, delete/undelete, moving between columns (which converts estimate → RO → invoice as the shop's columns are set). Sending to the customer is `POST /message` with an order share (customer message: owner's yes). Web app only: MOTOR/HD parts & labor lookup, vehicle diagrams & procedures, maintenance schedules, card view settings |
| Features / Customers | 8 | API | Customers (incl. fleets), emails, phones, vehicles, messages. Overpayment credits: web app only |
| Features / Calendar | 6 | Partly | Appointments: create, change, search. Reminder and calendar settings: web app only |
| Features / Inspections | 5 | API | Inspections, items, templates, quick notes; sending to the customer is `POST /message` (inspection share) |
| Features / Inventory | 10 | Partly | Parts, tires, fees, labor, categories, tire models, brands, vendors, part reservation, returns search, availability. Receiving purchase orders, creating manual draft POs, and part and core returns from start to refund go through the web app's own routes (`receive_purchase_order`, `create_part_return`, `update_part_return`, `delete_part_return`). Web app only: barcode and TIN scanning, bulk adjustments as a tool |
| Features / Payments on Orders | 7 | Partly | Recording payments, deposits, bulk payments and refunds (money: owner's yes), statements. Web app only: coupons, sending receipts |
| Features / Time Clocks | 1 | API | Clock in/out, timesheets, notes, users on the clock |
| Features / General | 12 | Partly | Labels (tags), global search through the search routes, internal notes on orders, restore (undelete). Web app only: audit logs, dashboards, import templates, lists and workflow views, keyboard shortcuts, oil stickers |
| Features / Best Practices | 3 | Reference | Message templates and tags are API; the rest is guidance |
| Shop Settings / Shop Settings | 17 | Partly | Labor matrix, pricing matrix, payment terms, tax settings, message templates, workflow statuses, labor rates. The rest (order, service card, document footer, vehicle, work request forms, preferred brands, costing method, PO & return, order checklist, online payment, language) is readable in the company config and changed in the web app |
| Shop Settings / Account Settings | 6 | API | Users, roles, role changes, each user's labor rate and commission, user notification settings, company logo |
| Reports (all 9 sections) | 45 | Web app only | Shopmonkey's built-in reports have no API. Their source records (orders, line items, payments, timesheets, inspections, purchase orders) are readable, and the MCP has three report tools of its own |
| Integrations / Integrations | 4 | Partly | Shopmonkey API and webhooks: API. ALLDATA and CARFAX: web app only |
| Integrations / Parts Procurement | 4 | Web app only | PartsTech, Nexpart and RepairLink ordering is a punch-out in the web app; the API reads the cart and swap lists only |
| Integrations / QuickBooks | 7 | Web app only | QuickBooks sync is set up and run in the web app |
| Shopmonkey Payments (6 sections) | 37 | Partly | Payment records and refunds are readable and writable. Card readers, payouts, disputes, surcharging, tipping, ACH, financing (Affirm, Sunbit) and Shopmonkey Capital: web app and Stripe only |
| Shopmonkey Accounting | 7 | Web app only | No accounting API |
| CRM Essentials (5 sections) | 14 | Web app only | Campaigns, SMS marketing, concierge, reviews manager, appointment scheduler. One-off customer messages are API (`POST /message`) |
| Shopmonkey HQ (2 sections) | 11 | Partly | Inventory transfers and location changes are API (transfers are switched off for this account). HQ reports, settings and data sharing: web app only |
| Shopmonkey for Techs Mobile App (2 sections) | 10 | Partly | The work behind the app (orders, inspections, time clocks, messages, canned services, appointments) is API. Face ID, push notifications and the VIN/plate scanner are app features |
| Getting Started (3 sections) | 8 | Reference | SMS registration and call forwarding are done with Shopmonkey support |
| FAQs | 18 | Reference | Plans, pricing, browsers, support policy, state invoice rules |
| Shopmonkey Academy, Master Series | 12 | Reference | Training |
| Release Notes (5 sections) | 74 | Reference | What changed and when |

## What this means for Northwest Motors

The day-to-day shop loop is all reachable: build and price the order, approve, assign technicians, inspect, clock
time, move it through the columns, invoice, record the payment, label it. The parts that are not:

1. Purchase orders are placed with vendors in the web app (or by the parts integrations). The MCP reads, searches,
   receives and deletes them, creates manual drafts, and runs part and core returns to the refund.
2. Built-in reports are web app only. The MCP computes from the records instead.
3. Parts ordering through PartsTech, Nexpart and RepairLink, QuickBooks sync, card readers and payouts, CRM
   campaigns and accounting stay in the web app.

Every route the API publishes is in the catalog; when Shopmonkey adds routes, `npm run catalog:check` fails until the
catalog is regenerated.
