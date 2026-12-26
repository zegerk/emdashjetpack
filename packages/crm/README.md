# Jetpack CRM

Open **CRM contacts** in the EmDash admin sidebar. The page uses the host's `plugins:manage` permission. Admins can add a contact, find contacts by email prefix or stage, update details and tags, and record follow-up notes. The activity timeline shows lead submissions, stage changes, and notes. Separate tags with a pipe (`|`).

## Companies and saved segments

Open **CRM companies** to create a company and maintain its email, phone, and notes. Use **Assign company** on a contact to find and link its company. A contact has one company at a time. Its company page lists linked contacts and tasks.

Use **CRM segments** to save groups that match all or any of the selected conditions. A segment can match stage, a tag, an email prefix, or the presence or absence of synced DashCommerce orders. Start from **Create company segment** on a company to add that company as a condition. The member list evaluates current data each time it opens. Use **Scan next contacts** when a page has further contacts to evaluate. [Jetpack CRM companies](https://kb.jetpackcrm.com/knowledge-base/manage-companies-in-jetpack-crm/) · [Jetpack CRM segments](https://kb.jetpackcrm.com/knowledge-base/add-a-new-segment/)

## Tasks and reminders

Open **CRM tasks** for the agenda, or add a task from its contact or company. Use UTC dates and times for the start and optional end. Assign an EmDash administrator by email and mark it complete or reopen it from its detail page. The agenda offers date and status filters. Choose **All tasks** to include tasks hidden from the agenda.

The optional reminder is due 24 hours before the start. It uses EmDash's scheduler and configured email provider and sends a link to the assignee. Completed tasks and tasks that have already started are skipped. If the host cannot confirm delivery, the task shows an uncertain reminder status. The scheduler avoids automatically resending those reminders. [Jetpack CRM Task Scheduler](https://kb.jetpackcrm.com/knowledge-base/jetpack-crm-task-scheduler/)

## Quotes, invoices, and transactions

Open **CRM quotes** or **CRM invoices** in the EmDash admin. A draft can use an existing contact email, or you can start it from **Billing documents** on a contact or company. Each draft stores a recipient snapshot, a currency, business and billing details, an optional date, and terms.

Add line items with a unit price, quantity, and optional tax rate. Quantities allow three decimal places and prices follow the document currency. The CRM rounds each line subtotal and its tax separately to the nearest minor unit. **Preview document** opens a copyable text view with line items and totals.

Issuing a quote or invoice locks its billing details and line items. Staff can record quote acceptance or decline and create one linked invoice draft from an accepted quote. The draft copies the quote's line items and billing details. Choose its own due date before issuing it. Jetpack CRM's WordPress guide describes creating a separate invoice after acceptance. [Jetpack CRM quote guide](https://kb.jetpackcrm.com/knowledge-base/how-do-i-create-a-quote/) · [Jetpack CRM invoice guide](https://kb.jetpackcrm.com/knowledge-base/how-to-use-the-invoice-builder/)

On an issued invoice, record payments already received, refunds already issued, or credit notes using a date, amount, and reference. Partial payments reduce the balance, credits reduce the amount owed, and refunds reduce net payments. Reusing a reference with the same type and details returns the existing entry. The transaction history retains the staff account and recording time. An issued invoice with zero transactions can be voided.

Staff can enter transactions on manually issued invoices. DashCommerce invoices show the payment and completed refunds reported by the store. [Jetpack CRM invoices, transactions, and orders](https://kb.jetpackcrm.com/knowledge-base/invoices-vs-transactions-vs-woocommerce-orders/)

### Record standalone transactions

Open a contact or company and choose **Transactions** to record a payment received, refund issued, or credit note without an invoice. Enter a positive amount, currency code, date, and reference, with an optional description. The entry belongs to the selected contact or company. These entries record activity that already happened and leave invoice balances unchanged. [Jetpack CRM transaction guide](https://kb.jetpackcrm.com/knowledge-base/how-do-i-create-a-transaction/)

Open **CRM transactions** to review entries across contacts and companies. Each entry retains the staff account and recording time. Within the same contact or company and transaction type, resubmitting a reference with identical details returns the existing entry. A conflicting submission leaves the original entry intact.

### Import WordPress companies and billing history

Use the bundled [WP-CLI exporter](tools/wordpress-billing-export.php) against a consistent copy of a WordPress site with Jetpack CRM's DAL3 tables. First import people with **Import WordPress contacts**. Export companies next, then contact relationships, followed by quotes, invoices, and standalone transactions. [Jetpack CRM migration guide](https://kb.jetpackcrm.com/knowledge-base/migrating-jetpack-crm/) · [Jetpack CRM companies](https://kb.jetpackcrm.com/knowledge-base/manage-companies-in-jetpack-crm/)

Run the exporter from the WordPress site with the path to the downloaded helper.

```sh
wp eval-file /path/to/wordpress-billing-export.php company 0 5 > companies.json
wp eval-file /path/to/wordpress-billing-export.php company-contact 0 5 > relationships.json
wp eval-file /path/to/wordpress-billing-export.php invoice 0 5 > invoices.json
```

For each batch, open **Import WordPress CRM** in EmDash, paste the JSON, and choose **Import records**. Use `nextAfter` as the starting ID in the next command of that kind. A batch with no records ends that export. Use `quote` and `transaction` for the remaining records. Invoice batches include their linked transactions.

Company billing resolves by the source site and WordPress company ID. Use the same source identifier for all batches. It defaults to the original site’s home URL. Pass it as the fourth argument when exporting from a copy on a different domain. On multisite, use WP-CLI’s `--url` to select the correct site.

To reuse a company already created in EmDash, copy its **Company ID** and enter a mapping such as `{"19":"<EmDash company ID>"}` when importing the WordPress company. The importer saves the mapping for later relationships and billing. This also lets you reuse a company from an earlier billing import that used a manual mapping.

Relationships match contacts by email. A contact can appear under several companies and retains their manually assigned primary company. Open **Company relationships** on a contact to see the links, or find the contact under the company’s **Contacts**. Imported relationships are included in company segments. Company portal access still requires a separate staff grant.

The importer preserves source IDs, document references, dates, supported statuses, amounts, line items, and invoice transaction links. Quote bodies come across as plain text. Imported documents are read-only and available for staff review and PDF download. Previously linked clients can view eligible issued documents through the existing portal access rules. Imported invoices cannot collect payments, failed and pending transactions stay outside balance calculations, and an invoice marked paid in WordPress stays settled even when its payment entry is missing.

Each document and its linked transactions are imported together. Repeating a batch skips existing source IDs and leaves their records intact. The form reports rejected records individually so you can correct recipient mappings or source data and retry. It accepts up to ten records per batch, forty lines per document, and one hundred transactions per invoice. Unassigned records remain visible to staff. WordPress templates, checkout credentials, and portal access links stay in WordPress. [Jetpack CRM source schema](https://github.com/Automattic/jetpack-crm/blob/trunk/includes/ZeroBSCRM.Database.php)

### Import WordPress attachments and custom billing fields

After the parent records exist in CRM, run the same exporter with these modes. Use the same source identifier as the original billing import, including when adding details to documents imported earlier.

```sh
wp eval-file /path/to/wordpress-billing-export.php billing-field 0 5 > fields.json
wp eval-file /path/to/wordpress-billing-export.php billing-attachment 0 1 > attachment.json
```

Submit each file through **Import WordPress CRM**. Pass `nextAfter` back to WP-CLI exactly as exported. An attachment cursor can include both a metadata ID and a file position. The exporter reads one attachment at a time, up to 1 MiB, from the local WordPress uploads or Jetpack CRM storage directory. Missing and oversized files are reported by record. Keep the export files private because they contain the original document bytes. [Jetpack CRM quote attachments](https://kb.jetpackcrm.com/knowledge-base/how-do-i-create-a-quote/) · [Jetpack CRM invoice attachments](https://kb.jetpackcrm.com/knowledge-base/how-to-use-the-invoice-builder/)

Open **WordPress details** on a quote or invoice or from the transaction list. CRM preserves custom field keys, labels, types, and stored values, including fields on transactions linked to an invoice. An invoice shows the source transaction ID alongside its fields. The same exported details can be reimported without duplicates. [Jetpack CRM custom fields](https://kb.jetpackcrm.com/knowledge-base/how-to-use-custom-fields-in-jetpack-crm/)

Imported attachments start private to CRM administrators and appear under **Manage attachments** alongside files uploaded in CRM.

### Manage quote and invoice attachments

With the Astro integration enabled, open a saved quote or invoice and choose **Manage attachments**. Select **Upload attachment** to add a file of up to 1 MiB, with an optional title and description. You can upload to drafts. Uploads start private and each file can be shared after the billing document is visible in the client portal. [Jetpack CRM quote attachments](https://kb.jetpackcrm.com/knowledge-base/how-do-i-create-a-quote/#quote-fields-explained) · [Jetpack CRM invoice attachments](https://kb.jetpackcrm.com/knowledge-base/how-to-use-the-invoice-builder/#add-attachments-in-invoices)

Choose **Share in portal** for each file you want clients to see. Clients open the billing document to find the attachments. Each download checks that the subscriber still has access through the linked contact or a grant for the billing company. Choose **Stop sharing** to remove the file from the portal and block future downloads from saved links.

Open **Replace or remove** beside an attachment to upload a replacement or remove the file. Both actions retire the previous download link for staff and clients. A replacement has its own link and starts private, so staff can review it before sharing. Replaying a WordPress import keeps removed or replaced files retired.

### Download billing PDFs

With the Astro client portal integration installed, administrators can choose **Download PDF** on a quote or invoice in the CRM or from its preview. The file includes the saved line items, totals, terms, and transactions. Drafts are labeled on every page and in the filename. The staff download uses the CRM admin permission, including for company-only documents. [Jetpack CRM document templates](https://kb.jetpackcrm.com/knowledge-base/templating-how-to-change-templates-pdfs-portal-emails/)

## Client portal

The starter installs the client portal at `/jetpack/client`. For another Astro site using the companion package, add `@emdashjetpack/astro/integration-client-portal` before `emdash()` in the Astro integrations and activate CRM in EmDash.

Invite the customer to EmDash as a **Subscriber** with the email on their CRM contact. After they verify the account, open the contact in CRM and select **Grant portal access**. Share the client portal address with the customer. It uses the site's EmDash session.

The customer sees issued documents addressed to that contact's current email. Drafts stay in the staff workspace. Customers can respond to an open quote and review recorded invoice payments, refunds, and credits. The CRM records quote responses under the linked account, and an accepted quote is eligible for the existing staff invoice conversion.

Select **Download PDF** on an issued quote or invoice to save a copy with its line items, totals, terms, and recorded transactions. The PDF is generated on demand from the same authorized document view. It includes synced DashCommerce amounts and completed refunds when present. Text outside the bundled Latin, Greek, and Cyrillic Noto Sans font remains available in the online document. [Jetpack CRM document templates](https://kb.jetpackcrm.com/knowledge-base/templating-how-to-change-templates-pdfs-portal-emails/) · [Noto Sans source](https://github.com/notofonts/noto-fonts/blob/ffebf8c1ee449e544955a7e813c54f9b73848eac/hinted/ttf/NotoSans/NotoSans-Regular.ttf)

Use **Revoke portal access** to remove the link. Changing the CRM contact email also clears the link. Documents already addressed to the old email remain in the staff workspace. [Jetpack CRM client portal](https://kb.jetpackcrm.com/knowledge-base/how-does-the-client-portal-work/)

### Deliver quotes and invoices

Set **Client portal URL** in the CRM plugin settings to the full HTTPS URL ending in `/jetpack/client` and configure an EmDash email provider. Open an issued quote or invoice and choose **Deliver in portal**. Copy the link to send it yourself or choose **Send portal link** to email it from CRM. Personal documents go to their addressed contact's linked email. For a company-owned document, enter the linked email of a representative with current access to that company. The company billing email is suggested when present, and it must meet the same access check to receive email.

The email contains the portal link. The recipient signs in to view the document, download its PDF, respond to a quote, or pay an eligible invoice. Forwarded links still require the viewer's own portal access. CRM keeps a record of each email attempt on the delivery screen. [Jetpack CRM quote delivery](https://kb.jetpackcrm.com/knowledge-base/how-do-i-create-a-quote/) · [Jetpack CRM system emails](https://kb.jetpackcrm.com/knowledge-base/system-emails-in-jetpack-crm/)

### Customize quote and invoice emails

In the CRM plugin settings, edit **Quote email subject**, **Quote email body**, **Invoice email subject**, or **Invoice email body**. Blank fields use the standard message for that document type. Both subjects and bodies are plain text. Use `{{bill_to_name}}`, `{{business_name}}` (the document issuer), `{{document_reference}}`, and `{{document_type}}` to personalize the message.

The secure URL appears where you put `{{portal_url}}` on its own line in the body. If you leave that line out, CRM appends the URL. Staff see the rendered subject and body in **Deliver in portal** before sending. If the email changes after the preview opens, CRM asks the sender to review the updated message. [Jetpack CRM template settings](https://kb.jetpackcrm.com/knowledge-base/editing-system-email-templates/)

### Share files

With the Astro companion enabled, open a CRM contact or company and choose **Files**. Upload a file of up to 1 MiB with an optional title and description. Uploads start private. Choose **Share in portal** to let linked clients download a copy, or **Stop sharing** to remove it from the portal. Files use private plugin storage. Each download checks the current contact link or the current grant for that specific company. Clients find the file under **Shared files** in their personal or company portal. [Jetpack CRM contact attachments](https://kb.jetpackcrm.com/knowledge-base/adding-documents-files-or-notes-to-the-contact-record/)

### Receive files from clients

Turn on **Allow clients to upload files** in the CRM plugin settings. In the portal, clients open **Shared files** and select **Your uploads** to send a file of up to 1 MiB. The personal portal saves the file to the linked contact. A company portal saves it to that company when the client has an active grant. Staff see who sent it on the record’s **Files** page. Each submission is visible to the uploader and staff until staff choose to share it with the rest of the portal audience. Turning uploads off stops new submissions. Previous uploads remain available to the people who can access them. [Jetpack CRM client uploads](https://kb.jetpackcrm.com/knowledge-base/adding-documents-files-or-notes-to-the-contact-record/)

To send a supporting file for a specific quote or invoice, clients open that document, choose **View attachments**, and select **Your uploads**. Staff find the submission and uploader under **Manage attachments** on the billing record. Viewing and downloading submissions requires current access to that document, including a current company grant for company billing records.

In **Your uploads**, clients can replace or remove their own quote and invoice submissions while they have access to the document. Either action retires the old download link, including links to files staff had shared. A replacement starts private to the uploader and CRM staff. Turning uploads off blocks replacements and still lets clients remove earlier submissions.

### Notify staff about client attachment changes

Configure an EmDash email provider and set **Client attachment alert email** to the staff inbox that should receive alerts. CRM sends an email after a client successfully uploads, replaces, or removes a quote or invoice attachment. The alert names the client, file, and billing document and links to the staff-only attachment page. The link uses **Client portal URL** when set, with the EmDash site URL as its fallback. If delivery fails, the file change stays saved and EmDash logs the failure. Leave the address blank to turn off alerts.

Use **Staff attachment alert subject** and **Staff attachment alert body** to customize these plain-text alerts. Both fields support `{{attachment_action}}`, `{{attachment_filename}}`, `{{client_email}}`, `{{document_title}}`, `{{document_type}}`, `{{document_reference}}`, `{{business_name}}`, and `{{bill_to_name}}`. Put `{{portal_url}}` on its own line to position the staff-only link. CRM inserts the link once or appends it at the end. Blank fields use their defaults. If the rendered message exceeds the email limits, CRM sends the default alert with the staff-only link.

### Notify clients about attachment changes

With an EmDash email provider and **Client portal URL** configured, turn on **Notify clients about attachment changes**. When staff share an attachment or replace or remove a shared file, CRM emails the linked contact for a personal document or the linked representatives with current access to the billing company. When staff replace or remove a private client submission, CRM emails only the uploader if they still have access. The email links to the quote or invoice and clients sign in to view it. Replacements still start private. A delivery failure leaves the attachment change saved.

Use **Client attachment alert subject** and **Client attachment alert body** to customize these plain-text emails. The same templates cover all three actions. Use `{{attachment_action}}` for `shared`, `replaced`, or `removed`. The templates also support `{{document_type}}`, `{{document_reference}}`, `{{business_name}}`, and `{{bill_to_name}}`. Put `{{portal_url}}` on its own line in the body to choose where the secure link appears. CRM inserts the link once or appends it at the end. Blank fields use their defaults. If a rendered template exceeds the email limits, CRM sends the default alert with the secure link. [Jetpack CRM system email templates](https://kb.jetpackcrm.com/knowledge-base/editing-system-email-templates/)

### Give one contact access to several companies

On a linked contact, choose **Manage company portal access** and grant access separately to each company the person represents. That person signs in with their existing email and selects a company under **Company documents**. Each grant allows them to view and download company-owned quotes and invoices, respond to company quotes, and pay company invoices. A document addressed to another contact stays private even when it also carries a company association. The contact's CRM company field continues to control company grouping in the staff workspace.

A company can have its own billing email. When a company invoice has no billing email, checkout uses the signed-in representative's email. Revoke one company in the access picker to remove that company's documents immediately. Revoking the contact's portal account or changing its CRM email clears all company grants. [Jetpack CRM company records](https://kb.jetpackcrm.com/knowledge-base/manage-companies-in-jetpack-crm/)

### Accept payment on a CRM invoice

Set `EMDASH_ENCRYPTION_KEY` for EmDash before saving credentials. In the CRM plugin settings, set **Client portal URL** to the full client portal URL, for example `https://example.com/jetpack/client`. Existing Stripe-only setups can keep using the Stripe return URL setting.

Register each configured provider's webhook on that site. Use account credentials for the same mode as the webhook. Verified test transactions update the test site's invoices.

| Provider    | CRM settings and provider webhook                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paystack    | Add a secret or restricted Paystack API key. For a restricted key, allow transaction initialization and verification and use the webhook signing secret. Add the signing secret whenever the integration uses `Paystack-Signature`. Register `/_emdash/api/plugins/emdashjetpack-crm/paystack-invoice-webhook` for `charge.success`. Legacy endpoints can use `X-Paystack-Signature` with the API key. Paystack supports NGN, USD, GHS, ZAR, KES, and XOF by account. |
| Flutterwave | Add the Flutterwave v3 secret key and the webhook secret hash. Register `/_emdash/api/plugins/emdashjetpack-crm/flutterwave-invoice-webhook` for `charge.completed` and enable webhook retries. Hosted checkout supports NGN, USD, GBP, EUR, KES, GHS, ZAR, UGX, TZS, RWF, XOF, XAF, ZMW, MWK, and EGP by account.                                                                                                                                                    |
| Stripe      | Add the Stripe API key and webhook signing secret. Register `/_emdash/api/plugins/emdashjetpack-crm/stripe-invoice-webhook` as a snapshot event destination for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, and `checkout.session.expired`. The API key must allow creating, reading, and listing Checkout Sessions. Card payments are supported for AUD, CAD, CHF, EUR, GBP, JPY, NGN, NZD, USD, and ZAR by account.                   |

See the provider guides for configuring test and live delivery. [Paystack webhooks](https://paystack.com/docs/payments/webhooks/) · [Flutterwave webhooks](https://developer.flutterwave.com/docs/webhooks) · [Stripe Checkout fulfillment](https://docs.stripe.com/checkout/fulfillment)

A linked customer can pay the saved balance of an issued CRM invoice using any configured provider that supports its currency and amount. The portal offers the current checkout while the invoice is awaiting confirmation. Use **Check payment status** in the portal or **Check checkout status** in CRM to verify it on demand. CRM records one confirmed payment and updates the invoice balance. Manual transactions and voiding are unavailable during an active checkout.

Keep the current credentials until pending payments have cleared. Paystack uses the account's Payment Session Timeout to recover abandoned checkouts. Without a finite timeout, the invoice continues to use the active Paystack reference. Flutterwave checkouts run for one hour and CRM confirms they have closed before allowing another payment. [Paystack Payment Session Timeout](https://paystack.com/docs/api/integration/) · [Flutterwave hosted checkout](https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard)

If DashCommerce already receives webhooks on the same provider account, keep its delivery configured. Use a second webhook endpoint where supported, a separate provider account for CRM, or an existing webhook relay that forwards the original payload and signature. Clients and staff can still check a payment's status manually when the CRM webhook has no delivery.

### Reconcile standalone invoice refunds

Issue refunds in the original payment gateway. In CRM, open the standalone invoice and choose **Check gateway refunds**. CRM reads the refund records for the saved payment with the configured gateway credentials. Stripe uses the payment intent. Paystack and Flutterwave verify the original charge to identify the refund records. Restricted provider keys need permission to read the relevant payments and refunds.

CRM records finalized refunds in **Transactions** and shows them in the client portal and invoice PDF. A gateway refund reduces net receipts and leaves the amount already settled uncollectible. Repeating the check preserves one transaction per provider refund. If a historic manual refund has the same provider refund ID and amount, CRM links the existing transaction. Unmatched manual refunds against online funds require reconciliation before the gateway entries can be imported. [Stripe refund list](https://docs.stripe.com/api/refunds/list) · [Paystack refund statuses](https://paystack.com/docs/payments/refunds/) · [Flutterwave v3 refund statuses](https://developer.flutterwave.com/docs/payment-operations/refunds)

## Website leads

Submit JSON to `POST /_emdash/api/plugins/emdashjetpack-crm/leads` from your site. The form accepts an email address, optional name, source, tags, and a note. Notes appear in the contact timeline.

New contacts start at the lead stage. Repeat submissions match the normalized email and keep the original contact ID and stage. Tags are merged and each accepted submission is recorded in the timeline. Names saved from the admin page or imported from WordPress take precedence over names supplied by visitors.

A successful response provides `data.ok`, `data.contactId`, and `data.created` inside the EmDash response envelope. Invalid input returns `data.error = "invalid_payload"`. A filled `website_url` honeypot returns `data.error = "spam_rejected"`. Both outcomes leave contacts unchanged.

## Import contacts from WordPress

Export contacts from Jetpack CRM and keep an original copy. In EmDash, open **CRM contacts → Import WordPress CSV** and paste up to 50 contact rows and 48 KiB per batch. Include the header in each batch, and retain whole CSV records when splitting a file with quoted line breaks. English header names are case-insensitive.

| CSV column                              | EmDash mapping                                                                                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Email`                                 | Required. Trimmed and matched case-insensitively against the existing CRM.                                                                             |
| `Name`, or `First Name` and `Last Name` | Display name.                                                                                                                                          |
| `Status`                                | `Lead`, `Qualified`, `Customer`, and `Churned` map to the corresponding stages. A blank status defaults to Lead.                                       |
| `Stage`                                 | Optional override. For a custom WordPress status, add this column and choose the EmDash stage. The original status is retained on the imported record. |
| `Tags`                                  | Pipe-separated tags, as exported by Jetpack CRM.                                                                                                       |
| `ID` or `Contact ID`                    | Optional numeric Jetpack CRM record ID retained for reconciliation.                                                                                    |

An invalid row or repeated email within a batch prevents that batch from starting. Existing EmDash contacts are skipped, preserving their details and activity. If a write fails partway through a batch, submit the same batch again. Successfully saved emails will be skipped. New records use the time of import and start with an import activity entry. Additional export columns stay in the original CSV.

Back up the EmDash database before importing into an existing site. To undo a batch, use the site's backup recovery procedure and account for changes made after the backup. The WordPress source remains available for reconciliation.

## Sync DashCommerce

The DashCommerce integration matches the role WooSync plays for Jetpack CRM. It imports customers, associates existing contacts by normalized email, and then retains the DashCommerce customer ID for future orders. A paid order can move a lead or qualified contact to Customer. The integration respects stages explicitly changed in CRM. The **DashCommerce orders** view on a contact shows order status, amounts per currency, line items, and refund records.

Use a host that already runs a compatible DashCommerce Core release alongside Jetpack CRM. Core 0.5.0 supports EmDash 1.6 and ships a patch for 1.6.0. The default Jetpack starter ships with EmDash 1.7 and requires a DashCommerce release that supports that version before enabling sync. [DashCommerce Core 0.5.0 package](https://www.npmjs.com/package/@dashcommerce/core/v/0.5.0)

On a compatible host using the Jetpack starter Worker, set `JETPACK_DASHCOMMERCE_PLUGIN_ID` to the installed store plugin ID, usually `dashcommerce`. The existing Cron Trigger runs one page per invocation.

On EmDash 1.6, use the object-style Cloudflare Worker and call the same helper from its scheduled handler. Keep EmDash's maintenance call in the handler.

```ts
import worker from "@emdash-cms/cloudflare/worker";
import { syncDashCommerce } from "@emdashjetpack/astro/dashcommerce-sync";

export { EmDashRoom, EmDashRoomSite, PluginBridge } from "@emdash-cms/cloudflare/worker";

export default {
  ...worker,
  async scheduled(controller, env, ctx) {
    await worker.scheduled(controller, env, ctx);
    await syncDashCommerce("dashcommerce");
  },
};
```

The relay reads DashCommerce's authenticated admin route implementations through EmDash's server runtime. It forwards selected customer and order fields to a private CRM route. The integration uses no payment credentials, outbound hosts, or write access to DashCommerce. A poll processes up to 10 customers and five orders. Each list starts over after reaching its end, so subsequent passes reconcile changes to older orders and refunds. The cursor advances after a successful page. A failed page retries on the next scheduled invocation. Update latency therefore depends on store size and the cron interval.

DashCommerce owns payment actions. Customer address sync to CRM contact profiles, product-based tagging and segments, WooSync status mapping and order deletion settings, and multiple remote store connections remain parity work. [WooSync settings](https://kb.jetpackcrm.com/knowledge-base/woocommerce-sync-settings/) · [DashCommerce integration hooks issue](https://github.com/emdashCommerce/dashcommerce/issues/123)

CRM sync reads settled order and refund data independently of the DashCommerce payment provider. Paystack is published as `@dashcommerce/paystack`. The Flutterwave provider has merged upstream and requires DashCommerce Core 0.6 or later. At the time of verification, the latest published Core was 0.5.0 and the Flutterwave package was awaiting its first npm release. Provider checkout starts from a DashCommerce cart. For standalone invoices, configure Paystack, Flutterwave, or Stripe in the CRM settings above. [Paystack package](https://www.npmjs.com/package/@dashcommerce/paystack) · [Flutterwave merge](https://github.com/emdashCommerce/dashcommerce/pull/107) · [DashCommerce release](https://github.com/emdashCommerce/dashcommerce/releases/tag/v0.5.0)

### Create invoices from paid orders

In the CRM plugin settings, enable **Create invoices from paid DashCommerce orders**. The optional invoice business name and details apply to new invoices. The site name is the default business name. Once enabled, the scheduled sync issues one invoice per fully paid order, including older orders reached by the next full pass. Orders on hold and snapshots with missing or inconsistent monetary details remain visible in the order history.

The invoice copies the order's billing recipient, line amounts, and exact currency totals, including discounts, shipping, and tax. Use **View CRM invoice** from a synced order or **View DashCommerce order** from its invoice. A linked customer can view the invoice from the client portal when it matches the contact's current email. [Jetpack CRM order invoicing](https://kb.jetpackcrm.com/knowledge-base/importing-products-and-invoices/)

Handle payments and refunds in DashCommerce. A succeeded refund appears on the CRM invoice and changes its status to **Partially refunded** or **Refunded**. The original invoiced amount remains visible and the balance due stays at zero. Pending refunds stay in the order history. Turning off invoice creation leaves existing documents available and continues to reconcile their transactions. The published invoice keeps its original recipient, issuer, and amounts. Invoices entered manually for the same orders remain separate records.

## Port scope

The reference was Automattic's Jetpack CRM 6.8.7. This package uses an independent MIT-licensed implementation. The WordPress plugin is GPLv2. Its PHP, admin UI, and assets were used as references for behavior and data mapping and were not copied. [WordPress plugin listing](https://wordpress.org/plugins/zero-bs-crm/) · [6.8.7 source](https://plugins.svn.wordpress.org/zero-bs-crm/tags/6.8.7/)

| WordPress behavior                                                                                                            | EmDash responsibility                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Activation installs CRM tables and sets up the admin workflow. Contact records, tags, and activity use CRM-owned data tables. | The existing sandboxed plugin declares its contact collection and Block Kit admin page. Existing lead records are readable without a storage rewrite. The package declares `users:read` and `email:send` for staff reminders. Online invoice checkout restricts outbound requests to `api.stripe.com`, `api.paystack.co`, and `api.flutterwave.com`. |
| Contact views, role-based permissions, tags, activity, and mapped CSV import.                                                 | The admin route uses EmDash's plugin-management permission. The package supports contact creation and editing, stage and email filters, activity, and an insert-only contact CSV import. WordPress-specific roles, owners, aliases, custom fields, contact merge and deletion, and historical activity import remain outside this port.              |
| Lead form shortcodes, blocks, and integrations.                                                                               | Existing Astro lead forms post to the public capture endpoint. Form definitions, WordPress shortcodes, and third-party form integrations require separate work.                                                                                                                                                                                      |
| Companies, saved segments, and scheduled follow-up tasks.                                                                     | CRM storage holds company links, segment definitions, and company or contact tasks. The EmDash scheduler delivers staff reminders. The agenda presents tasks as a date-filtered list.                                                                                                                                                                |
| Quotes, invoice line items, taxes, payments, refunds, and client portal documents.                                            | The admin supports issuing quotes and invoices, recording quote decisions, itemized taxes, and invoice transactions. The portal checks the linked subscriber against the document recipient or an explicit company grant.                                                                                                                            |
| REST APIs, WooCommerce sync, mail, and automation.                                                                            | The contact port uses a private Block Kit route and the existing leads endpoint. The scheduled DashCommerce relay covers customer, order, refund, and optional invoice sync. WordPress API compatibility, campaign automation, and paid extensions remain unported.                                                                                  |

### Core parity checklist

| Workflow                                 | Current state                                                                                                                      | Acceptance needed for parity                                                                                               |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Contacts, lead capture, and activity     | Contact records, tags, stages, notes, an existing site lead form, and replay-safe CSV import                                       | Configurable lead forms, custom fields, contact owners, aliases, merges, and portable contact export                       |
| Companies and segments                   | Company records, WordPress company and contact relationship import, and saved all/any segments                                     | Expand segment conditions to custom fields and deeper purchase criteria                                                    |
| Tasks and calendar                       | Date-filtered agenda, assigned tasks, completion, and email reminders                                                              | Add month and week calendar views, further staff permissions, and historical task migration                                |
| Quotes, invoices, and transactions       | Staff-issued documents, payments, DashCommerce reconciliation, and WordPress billing, attachment, and custom field imports         | —                                                                                                                          |
| Client portal                            | Linked subscribers receive authenticated document links in configurable emails, download shared files, and send files when enabled | —                                                                                                                          |
| Commerce sync                            | Scheduled DashCommerce customer and order sync with linked invoices and refund reconciliation                                      | Extend configurable mappings, handle source deletions, support multiple remote stores, and verify production store setup   |
| Permissions, migration, and integrations | EmDash plugin-management permission and contact import                                                                             | Map CRM staff roles and ownership, move related records and history, and expose supported integration and export contracts |
