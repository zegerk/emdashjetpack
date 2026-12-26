<?php
// SPDX-License-Identifier: MIT
// Run with wp eval-file. Reads Jetpack CRM DAL3 tables and writes one JSON batch.
if (!defined('WP_CLI') || !WP_CLI) {
    return;
}

global $wpdb, $ZBSCRM_t;

final class EmDashJetpackBillingExport {
    private $db;
    private $tables;

    public function __construct($db, array $tables) {
        $this->db = $db;
        $this->tables = $tables;
    }

    private function table(string $key): string {
        $name = $this->tables[$key] ?? '';
        if (!preg_match('/^[a-zA-Z0-9_]+$/D', $name)) {
            throw new RuntimeException('Jetpack CRM DAL3 tables are unavailable.');
        }
        return '`' . $name . '`';
    }

    private function rows(string $query, ...$parameters): array {
        $rows = $this->db->get_results($this->db->prepare($query, ...$parameters), ARRAY_A);
        if ($this->db->last_error || !is_array($rows)) {
            throw new RuntimeException('Could not read Jetpack CRM DAL3 tables.');
        }
        return $rows;
    }

    private function text($value): string {
        $withBreaks = preg_replace('/<\s*br\s*\/?\s*>|<\/\s*(?:p|li|div)\s*>/i', "\n", wp_unslash((string) $value));
        return trim(html_entity_decode(wp_strip_all_tags($withBreaks), ENT_QUOTES | ENT_HTML5, 'UTF-8'));
    }

    private function date($value): string {
        return (int) $value > 0 ? jpcrm_uts_to_date_str((int) $value, 'Y-m-d') : '';
    }

    private function currency($value): string {
        $code = strtoupper(trim((string) $value));
        return $code === '' || $code === '-1' ? zeroBSCRM_getCurrencyStr() : $code;
    }

    private function recipient(int $type, int $id, int $preferred = 0): array {
        $links = $this->table('objlinks');
        $rows = $this->rows(
            "SELECT DISTINCT zbsol_objtype_to AS type, zbsol_objid_to AS id FROM $links
             WHERE zbsol_objtype_from = %d AND zbsol_objid_from = %d AND zbsol_objtype_to IN (1, 2)",
            $type,
            $id
        );
        if ($preferred === ZBS_TYPE_CONTACT || $preferred === ZBS_TYPE_COMPANY) {
            $selected = array_values(array_filter($rows, static function ($link) use ($preferred) {
                return (int) $link['type'] === $preferred;
            }));
            if ($rows && !$selected) {
                throw new RuntimeException('The invoice recipient does not match its WordPress billing type.');
            }
            $rows = $selected;
        }
        if (count($rows) > 1) {
            throw new RuntimeException('Several recipients are linked. Resolve the recipient in WordPress.');
        }
        if (!$rows) {
            return [];
        }
        $owner = $rows[0];
        if ((int) $owner['type'] === ZBS_TYPE_COMPANY) {
            $companies = $this->table('companies');
            $company = $this->rows("SELECT zbsco_name FROM $companies WHERE ID = %d", $owner['id'])[0] ?? null;
            if (!$company) {
                throw new RuntimeException('The linked company is missing.');
            }
            return ['company' => (string) $owner['id'], 'name' => $this->text($company['zbsco_name'])];
        }
        $contacts = $this->table('contacts');
        $contact = $this->rows(
            "SELECT zbsc_email, zbsc_fname, zbsc_lname FROM $contacts WHERE ID = %d",
            $owner['id']
        )[0] ?? null;
        if (!$contact || !is_email($contact['zbsc_email'] ?? '')) {
            throw new RuntimeException('The linked contact is missing a usable email.');
        }
        return [
            'contactEmail' => $contact['zbsc_email'],
            'name' => $this->text($contact['zbsc_fname'] . ' ' . $contact['zbsc_lname']),
        ];
    }

    private function transaction(array $row): array {
        $typeLabel = strtolower($this->text($row['zbst_type']));
        $types = ['Sale' => 'payment', 'Refund' => 'refund', 'Credit Note' => 'credit'];
        foreach ($types as $label => $kind) {
            if ($typeLabel === strtolower($label) || $typeLabel === strtolower(__($label, 'zero-bs-crm'))) {
                $transactionKind = $kind;
                break;
            }
        }
        $sourceStatus = strtolower($this->text($row['zbst_status']));
        foreach (['Succeeded', 'Completed', 'Failed', 'Refunded', 'Processing', 'Pending', 'Hold', 'Cancelled'] as $label) {
            if ($sourceStatus === strtolower($label) || $sourceStatus === strtolower(__($label, 'zero-bs-crm'))) {
                $status = $label;
                break;
            }
        }
        if (!isset($transactionKind, $status)) {
            throw new RuntimeException('The transaction type or status is unsupported.');
        }
        $date = $this->date($row['zbst_date']) ?: $this->date($row['zbst_created']);
        $amount = (string) $row['zbst_total'];
        if ($transactionKind !== 'payment') {
            $amount = ltrim($amount, '-');
        }
        return [
            'id' => (string) $row['ID'],
            'kind' => $transactionKind,
            'status' => $status,
            'amount' => $amount,
            'reference' => $this->text($row['zbst_ref']) ?: (string) $row['ID'],
            'description' => $this->text($row['zbst_desc']) ?: $this->text($row['zbst_title']),
            'occurredOn' => $date,
            'currency' => $this->currency($row['zbst_currency']),
        ];
    }

    private function lines(int $type, int $id, string $currency): array {
        $items = $this->table('lineitems');
        $links = $this->table('objlinks');
        $rows = $this->rows(
            "SELECT item.* FROM $items AS item WHERE item.ID IN
             (SELECT zbsol_objid_from FROM $links WHERE zbsol_objtype_from = %d
              AND zbsol_objtype_to = %d AND zbsol_objid_to = %d)
             ORDER BY item.zbsli_order, item.ID LIMIT 41",
            ZBS_TYPE_LINEITEM,
            $type,
            $id
        );
        $result = [];
        foreach ($rows as $row) {
            if (!in_array((string) $row['zbsli_currency'], ['', '-1', $currency], true)) {
                throw new RuntimeException('The line currency differs from the document.');
            }
            $description = trim($this->text($row['zbsli_title']) . "\n" . $this->text($row['zbsli_desc']));
            $result[] = [
                'id' => (string) $row['ID'],
                'description' => $description ?: 'Line item',
                'quantity' => (string) ($row['zbsli_quantity'] ?? '1'),
                'price' => (string) $row['zbsli_price'],
                'amounts' => [
                    'subtotal' => (string) $row['zbsli_net'],
                    'tax' => (string) $row['zbsli_tax'],
                    'total' => (string) $row['zbsli_total'],
                ],
            ];
        }
        return $result;
    }

    private function invoiceEntries(int $id, string $currency): array {
        $transactions = $this->table('transactions');
        $links = $this->table('objlinks');
        $rows = $this->rows(
            "SELECT txn.*, (SELECT COUNT(DISTINCT zbsol_objid_to) FROM $links
                WHERE zbsol_objtype_from = %d AND zbsol_objid_from = txn.ID
                AND zbsol_objtype_to = %d) AS invoice_count
             FROM $transactions AS txn WHERE txn.ID IN
             (SELECT zbsol_objid_from FROM $links WHERE zbsol_objtype_from = %d
              AND zbsol_objtype_to = %d AND zbsol_objid_to = %d)
             ORDER BY txn.zbst_date, txn.ID LIMIT 101",
            ZBS_TYPE_TRANSACTION,
            ZBS_TYPE_INVOICE,
            ZBS_TYPE_TRANSACTION,
            ZBS_TYPE_INVOICE,
            $id
        );
        $entries = [];
        foreach ($rows as $row) {
            $entry = $this->transaction($row);
            if ((int) $row['invoice_count'] !== 1 || $entry['currency'] !== $currency) {
                throw new RuntimeException('A transaction is linked to several invoices or has a different currency.');
            }
            $entries[] = $entry;
        }
        return $entries;
    }

    private function document(string $kind, array $row): array {
        $isQuote = $kind === 'quote';
        $type = $isQuote ? ZBS_TYPE_QUOTE : ZBS_TYPE_INVOICE;
        $prefix = $isQuote ? 'zbsq_' : 'zbsi_';
        $id = (int) $row['ID'];
        $currency = $this->currency($row[$prefix . 'currency']);
        $reference = $this->text($row[$prefix . 'id_override']) ?: (string) $id;
        $base = [
            'kind' => $kind,
            'id' => (string) $id,
            'reference' => $reference,
            'date' => $this->date($row[$prefix . 'date']) ?: $this->date($row[$prefix . 'created']),
            'issuer' => $this->text(zeroBSCRM_getSetting('businessname')) ?: get_bloginfo('name'),
            'currency' => $currency,
            'lines' => $this->lines($type, $id, $currency),
        ] + $this->recipient($type, $id, (int) ($row['zbsi_address_to_objtype'] ?? 0));
        $updated = $this->date($row[$prefix . 'lastupdated']);
        if ($updated) {
            $base['updatedOn'] = $updated;
        }
        if ($isQuote) {
            $accepted = $this->date($row['zbsq_accepted']);
            $value = (string) ($row['zbsq_value'] ?? '0');
            $base += [
                'title' => $this->text($row['zbsq_title']) ?: 'Quote ' . $reference,
                'status' => $accepted ? 'accepted' : ((int) $row['zbsq_template'] > 0 ? 'issued' : 'draft'),
                'terms' => $this->text($row['zbsq_content']),
                'totals' => ['subtotal' => $value, 'tax' => '0', 'total' => $value],
            ];
            if ($accepted) {
                $base['decidedOn'] = $accepted;
            }
            return $base;
        }
        $statuses = ['Draft' => 'draft', 'Unpaid' => 'issued', 'Paid' => 'paid', 'Overdue' => 'overdue', 'Deleted' => 'void'];
        $sourceStatus = strtolower($this->text($row['zbsi_status']));
        foreach ($statuses as $label => $normalized) {
            if ($sourceStatus === strtolower($label) || $sourceStatus === strtolower(__($label, 'zero-bs-crm'))) {
                $status = $normalized;
                break;
            }
        }
        if (!isset($status)) {
            throw new RuntimeException('The invoice status is unsupported.');
        }
        $discount = (string) ($row['zbsi_discount'] ?? '0');
        if ($row['zbsi_discount_type'] === '%') {
            $discount = number_format((float) $row['zbsi_net'] * (float) $discount / 100, 2, '.', '');
        }
        return $base + [
            'title' => 'Invoice ' . $reference,
            'status' => $status,
            'issuerDetails' => $this->text($row['zbsi_addressed_from']),
            'recipientAddress' => $this->text($row['zbsi_addressed_to']),
            'dueOn' => $this->date($row['zbsi_due_date']),
            'totals' => [
                'subtotal' => (string) $row['zbsi_net'],
                'tax' => number_format((float) $row['zbsi_tax'] + (float) ($row['zbsi_shipping_tax'] ?? 0), 2, '.', ''),
                'total' => (string) $row['zbsi_total'],
                'shipping' => (string) ($row['zbsi_shipping'] ?? '0'),
                'discount' => $discount,
            ],
            'entries' => $this->invoiceEntries($id, $currency),
        ];
    }

    private function company(array $row): array {
        $address = function (array $fields) use ($row): string {
            $values = array_map(function ($field) use ($row) {
                return $this->text($row['zbsco_' . $field]);
            }, $fields);
            return implode("\n", array_filter($values, static function ($part) { return $part !== ''; }));
        };
        return [
            'kind' => 'company',
            'id' => (string) $row['ID'],
            'name' => $this->text($row['zbsco_name']),
            'email' => $this->text($row['zbsco_email']),
            'phone' => $this->text($row['zbsco_maintel']),
            'status' => $this->text($row['zbsco_status']),
            'address' => $address(['addr1', 'addr2', 'city', 'county', 'postcode', 'country']),
            'secondaryAddress' => $address(['secaddr1', 'secaddr2', 'seccity', 'seccounty', 'secpostcode', 'seccountry']),
        ];
    }

    private function companyContact(array $row): array {
        if (!is_email($row['contact_email'] ?? '')) {
            throw new RuntimeException('The linked WordPress contact is missing a usable email.');
        }
        return [
            'id' => (string) $row['ID'],
            'kind' => 'company-contact',
            'company' => (string) $row['zbsol_objid_to'],
            'contactEmail' => $row['contact_email'],
        ];
    }

    private function billingField(array $row): array {
        global $zbs;
        $type = (int) $row['zbscf_objtype'];
        $parentId = (int) $row['zbscf_objid'];
        $key = $row['zbscf_objkey'];
        $definition = $zbs->DAL->getActiveCustomFields(['objtypeid' => $type])[$key] ?? [];
        $kind = [ZBS_TYPE_QUOTE => 'quote', ZBS_TYPE_INVOICE => 'invoice', ZBS_TYPE_TRANSACTION => 'transaction'][$type];
        $record = [
            'id' => (string) $row['ID'],
            'kind' => 'billing-field',
            'parentKind' => $kind,
            'parentId' => (string) $parentId,
            'key' => $key,
            'label' => $this->text($definition[1] ?? $key),
            'fieldType' => $this->text($definition[0] ?? 'unknown'),
            'value' => (string) $row['zbscf_objval'],
        ];
        if ($type === ZBS_TYPE_TRANSACTION) {
            $links = $this->table('objlinks');
            $invoices = $this->rows(
                "SELECT DISTINCT zbsol_objid_to AS id FROM $links WHERE zbsol_objtype_from = %d
                 AND zbsol_objid_from = %d AND zbsol_objtype_to = %d LIMIT 2",
                ZBS_TYPE_TRANSACTION,
                $parentId,
                ZBS_TYPE_INVOICE
            );
            if (count($invoices) > 1) {
                throw new RuntimeException('The custom field belongs to a transaction linked to several invoices.');
            }
            if ($invoices) {
                $record['parentKind'] = 'invoice';
                $record['parentId'] = (string) $invoices[0]['id'];
                $record['transaction'] = (string) $parentId;
            }
        }
        return $record;
    }

    private function attachmentPath(string $path): ?string {
        if (strpos($path, "\0") !== false) {
            return null;
        }
        $private = function_exists('jpcrm_storage_dir_info')
            ? jpcrm_storage_dir_info()
            : ['path' => WP_CONTENT_DIR . '/jpcrm-storage'];
        $uploads = wp_get_upload_dir();
        $stored = str_replace('\\', '/', $path);
        foreach ([$private['path'] ?? '', $uploads['basedir'] ?? ''] as $allowed) {
            $root = $allowed !== '' ? realpath($allowed) : false;
            if (!$root || dirname($root) === $root || !is_dir($root)) {
                continue;
            }
            $prefix = rtrim(str_replace('\\', '/', $root), '/') . '/';
            $marker = '/' . basename($prefix) . '/';
            $relative = strpos($stored, $marker);
            // On restored copies, the stored absolute path can point to the old server.
            $paths = $relative === false ? [$stored] : [$stored, $prefix . substr($stored, $relative + strlen($marker))];
            foreach ($paths as $candidate) {
                $real = realpath($candidate);
                if ($real && strpos(str_replace('\\', '/', $real), $prefix) === 0 && is_file($real) && is_readable($real)) {
                    return $real;
                }
            }
        }
        return null;
    }

    private function billingAttachment(array $row, $file): array {
        if (!is_array($file) || !is_string($file['file'] ?? null)) {
            throw new RuntimeException('Invalid WordPress attachment entry.');
        }
        $path = $this->attachmentPath($file['file']);
        if (!$path) {
            throw new RuntimeException('Attachment bytes were not found in the WordPress uploads or CRM storage.');
        }
        $stream = @fopen($path, 'rb');
        if (!$stream) {
            throw new RuntimeException('Could not open the WordPress attachment.');
        }
        $bytes = stream_get_contents($stream, 1024 * 1024 + 1);
        fclose($stream);
        if ($bytes === false || $bytes === '' || strlen($bytes) > 1024 * 1024) {
            throw new RuntimeException('The attachment is empty, unreadable, or over 1 MiB.');
        }
        return [
            'id' => (string) $row['ID'],
            'kind' => 'billing-attachment',
            'parentKind' => (int) $row['zbsm_objtype'] === ZBS_TYPE_QUOTE ? 'quote' : 'invoice',
            'parentId' => (string) $row['zbsm_objid'],
            'asset' => hash('sha256', basename($file['file'])),
            'filename' => zeroBSCRM_files_baseName($file['file'], !empty($file['priv'])),
            'title' => '',
            'description' => '',
            'content' => base64_encode($bytes),
        ];
    }

    public function exportAttachment(string $after, string $source): array {
        $meta = $this->table('meta');
        [$id, $offset] = array_pad(explode(':', $after), 2, null);
        $offset = $offset === null ? null : (int) $offset;
        $result = ['source' => $source, 'nextAfter' => null, 'records' => []];
        while (true) {
            $where = $offset === null ? 'm.ID > %d' : 'm.ID = %d';
            $row = $this->rows(
                "SELECT m.ID, m.zbsm_objid, m.zbsm_objtype, m.zbsm_val FROM $meta AS m
                 WHERE $where AND m.zbsm_key = 'files' AND m.zbsm_objtype IN (%d, %d)
                 AND NOT EXISTS (SELECT 1 FROM $meta AS newer WHERE newer.zbsm_key = 'files'
                   AND newer.zbsm_objtype = m.zbsm_objtype AND newer.zbsm_objid = m.zbsm_objid AND newer.ID > m.ID)
                 ORDER BY m.ID LIMIT 1",
                $id,
                ZBS_TYPE_QUOTE,
                ZBS_TYPE_INVOICE
            )[0] ?? null;
            if (!$row) {
                return $result;
            }
            $id = (int) $row['ID'];
            $value = (string) $row['zbsm_val'];
            // DAL3 normally stores JSON. Earlier copies may contain serialized arrays.
            $files = $value === '' ? [] : json_decode($value, true);
            if (!is_array($files) && strpos($value, 'a:') === 0) {
                $files = @unserialize($value, ['allowed_classes' => false, 'max_depth' => 32]);
            }
            $index = $offset ?? 0;
            $offset = null;
            if (is_array($files)) {
                $files = array_values($files);
                if (!array_key_exists($index, $files)) {
                    continue;
                }
            }
            $result['nextAfter'] = is_array($files) && $index + 1 < count($files) ? "$id:" . ($index + 1) : $id;
            try {
                $result['records'][] = $this->billingAttachment($row, is_array($files) ? $files[$index] : null);
            } catch (RuntimeException $error) {
                $result['records'][] = ['id' => (string) $id, 'kind' => 'billing-attachment', 'error' => $error->getMessage()];
            }
            return $result;
        }
    }

    private function records(string $kind, int $after, int $limit): array {
        if ($kind === 'company-contact') {
            $links = $this->table('objlinks');
            $contacts = $this->table('contacts');
            return $this->rows(
                "SELECT link.ID, link.zbsol_objid_to, contact.zbsc_email AS contact_email FROM $links AS link
                 LEFT JOIN $contacts AS contact ON contact.ID = link.zbsol_objid_from
                 WHERE link.zbsol_objtype_from = %d AND link.zbsol_objtype_to = %d AND link.ID > %d
                 ORDER BY link.ID LIMIT %d",
                ZBS_TYPE_CONTACT,
                ZBS_TYPE_COMPANY,
                $after,
                $limit
            );
        }
        if ($kind === 'billing-field') {
            $fields = $this->table('customfields');
            return $this->rows(
                "SELECT ID, zbscf_objtype, zbscf_objid, zbscf_objkey, zbscf_objval FROM $fields
                 WHERE ID > %d AND zbscf_objtype IN (%d, %d, %d) ORDER BY ID LIMIT %d",
                $after,
                ZBS_TYPE_QUOTE,
                ZBS_TYPE_INVOICE,
                ZBS_TYPE_TRANSACTION,
                $limit
            );
        }
        $table = $this->table($kind === 'company' ? 'companies' : $kind . 's');
        $unlinked = '';
        if ($kind === 'transaction') {
            $links = $this->table('objlinks');
            $unlinked = "AND NOT EXISTS (SELECT 1 FROM $links
                WHERE zbsol_objid_from = record.ID AND zbsol_objtype_from = 5 AND zbsol_objtype_to = 4)";
        }
        return $this->rows(
            "SELECT record.* FROM $table AS record WHERE record.ID > %d $unlinked ORDER BY record.ID LIMIT %d",
            $after,
            $limit
        );
    }

    public function export(string $kind, int $after, int $limit, string $source): array {
        $rows = $this->records($kind, $after, $limit);
        $result = ['source' => $source, 'nextAfter' => null, 'records' => []];
        foreach ($rows as $row) {
            $id = (int) $row['ID'];
            $result['nextAfter'] = $id;
            try {
                switch ($kind) {
                    case 'company':
                        $record = $this->company($row);
                        break;
                    case 'company-contact':
                        $record = $this->companyContact($row);
                        break;
                    case 'billing-field':
                        $record = $this->billingField($row);
                        break;
                    case 'transaction':
                        $record = $this->transaction($row) + $this->recipient(ZBS_TYPE_TRANSACTION, $id);
                        break;
                    default:
                        $record = $this->document($kind, $row);
                }
                $result['records'][] = $record;
            } catch (RuntimeException $error) {
                $result['records'][] = ['id' => (string) $id, 'kind' => $kind, 'error' => $error->getMessage()];
            }
        }
        return $result;
    }
}

$kind = $args[0] ?? '';
$after = $args[1] ?? '0';
$limit = $args[2] ?? '5';
$source = $args[3] ?? home_url();
if (!in_array($kind, ['company', 'company-contact', 'quote', 'invoice', 'transaction', 'billing-field', 'billing-attachment'], true) ||
    !preg_match($kind === 'billing-attachment' ? '/^\d{1,10}(?::\d{1,10})?$/D' : '/^\d{1,10}$/D', $after) ||
    !ctype_digit($limit) || (int) $limit < 1 || (int) $limit > 10) {
    WP_CLI::error('Usage: wp eval-file wordpress-billing-export.php <company|company-contact|quote|invoice|transaction|billing-field|billing-attachment> [nextAfter] [limit:1-10] [source]');
}
if (!isset($ZBSCRM_t['objlinks']) || !function_exists('jpcrm_uts_to_date_str')) {
    WP_CLI::error('Activate a DAL3 version of Jetpack CRM before exporting.');
}
try {
    $exporter = new EmDashJetpackBillingExport($wpdb, $ZBSCRM_t);
    $batch = $kind === 'billing-attachment'
        ? $exporter->exportAttachment($after, $source)
        : $exporter->export($kind, (int) $after, (int) $limit, $source);
    $json = wp_json_encode($batch, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    $maxBytes = $kind === 'billing-attachment' ? (int) ceil(1024 * 1024 / 3) * 4 + 4096 : 90 * 1024;
    if (!is_string($json) || strlen($json) > $maxBytes) {
        WP_CLI::error('This export batch is too large. Retry with a lower limit.');
    }
    WP_CLI::line($json);
} catch (RuntimeException $error) {
    WP_CLI::error($error->getMessage());
}
