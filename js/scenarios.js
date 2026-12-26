// One-click demo scenarios. Synthetic reports written for this project.
export const SCENARIOS = {
  valid: {
    label: "Valid IDOR report",
    text: `Title: IDOR in payment receipt endpoint exposes other customers' receipts
Target: https://shop.example.com/api/receipts/1042

Steps to reproduce:
1. Log in as a normal customer and open your own receipt at GET /api/receipts/1042
2. Change the receipt id to 1043, which belongs to another customer
3. Observe the full receipt of the other customer, including name, address and payment total
4. Repeat with sequential ids to enumerate receipts of many customers

Impact: Any authenticated customer can enumerate and download payment receipts of all other customers. Receipts contain full names, home addresses and purchase history. There is no ownership check on the endpoint.

Expected: The server returns 403 when the receipt belongs to another customer.
Actual: The server returns 200 with the other customer's receipt.

Evidence: curl transcript attached, status 200 response shown in screenshot.`,
  },
  duplicate: {
    label: "Likely duplicate",
    text: `Title: Invoice download IDOR lets users get invoices of other customers
Target: https://billing.example.com/api/invoices/881/download

Steps to reproduce:
1. Log in and download your invoice from GET /api/invoices/{id}/download
2. Change the invoice_id parameter to another customer's invoice id
3. The server returns the other customer's invoice with name, address and payment totals
4. Sequential ids make enumeration of all invoices trivial

Impact: Authenticated users can enumerate invoices belonging to other customers because there is no ownership check. Invoices contain names, addresses and payment totals.

Evidence: request and response transcript attached.`,
  },
  weak: {
    label: "Weak report (gate blocks)",
    text: `critical!!! your site is hacked very dangerous trust me
i found a bug in login it is very bad and hackers can hack the whole site
please fix fast and give bounty`,
  },
};
