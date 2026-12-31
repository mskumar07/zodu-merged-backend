#!/usr/bin/env bash
#
# Applies every invoice-settings / item-description migration to one environment.
#
#   ./scripts/apply-migrations.sh local   # localhost:5432, run from the repo root
#   ./scripts/apply-migrations.sh uat     # runs from anywhere: UAT DB is on a reachable host
#   ./scripts/apply-migrations.sh prod    # RUN ON THE PROD HOST: postgres_prod is docker-internal
#
# checklist-service / employee-service / payroll-service / api-gateway have no
# migrations/*.sql yet — CHECKLIST_DB/EMPLOYEE_DB/PAYROLL_DB are wired up in
# every env case below so adding their first migration only needs one new
# `apply "$X_DB" x-service/migrations/foo.sql` line, no connection-plumbing.
#
# admin-service's admin_service database must already exist on the target
# Postgres server before running this (same as every other *_service/*-service
# database above — this script only creates tables inside a database, never
# the database itself, same as it has always done for the others).
#
# Every file is ADD COLUMN IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS,
# so re-running is safe and a partially-migrated database converges.
#
# Each apply() call is tracked in a per-database tbl_schema_migrations table
# (created automatically on first use). A file already recorded there is
# SKIPPED on subsequent runs — only newly added `apply` lines actually
# execute. This means re-running this script after everything is up to date
# is fast and touches nothing, and a fresh new migration file you add is the
# only thing that runs next time. The file-URL repoint and verification
# blocks near the bottom are plain idempotent UPDATE/SELECT statements, not
# schema migrations — they intentionally run every time, untracked.
#
# These must be applied BEFORE the new images serve traffic: the menu, sale and
# sale-return queries name `description` explicitly and the invoice-settings
# upsert writes the new columns, so an un-migrated database returns 500s.
set -euo pipefail

ENV="${1:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

case "$ENV" in
  local)
    # Local Postgres on this machine, same host/db names used manually via
    # psql during development. checklist-service/employee-service/
    # payroll-service/api-gateway have no migrations/*.sql yet — their DB
    # vars are wired up here so future migrations only need an `apply` line.
    # Override with LOCAL_DB_HOST=host.docker.internal when there's no native
    # psql client and this runs inside a `docker run ... postgres:16-alpine
    # bash scripts/apply-migrations.sh local` container instead (localhost
    # there means the container itself, not this machine).
    HOST="${LOCAL_DB_HOST:-localhost}"; PORT=5432; USER=postgres
    export PGPASSWORD='postgres'   # uncomment to skip the interactive prompt
    AUTH_DB=retail_auth_service
    RETAIL_DB=retail_restaurant_service
    RESTAURANT_DB=restaurant_service
    CHECKLIST_DB=checklist-service
    CHECKLIST_V2_DB=checklist_v2_service
    EMPLOYEE_DB=employee-service
    ATTENDANCE_DB=attendance-service
    PAYROLL_DB=payroll-service
    ADMIN_DB=admin_service
    FILE_DB=file_service
    # api-gateway (not the frontend on 5173) — it proxies /auth/* to
    # auth-service, so /auth/file/<key> is reachable through here, matching
    # how uat/prod point at their public gateway origins below.
    PUBLIC_BASE=http://localhost:5001
    run_sql() { psql -h "$HOST" -p "$PORT" -U "$USER" -d "$1" -v ON_ERROR_STOP=1 -f "$2"; }
    run_sql_str() { psql -h "$HOST" -p "$PORT" -U "$USER" -d "$1" -v ON_ERROR_STOP=1 -tAc "$2"; }
    run_sql_stdin() { psql -h "$HOST" -p "$PORT" -U "$USER" -d "$1" -v ON_ERROR_STOP=1; }
    ;;
  uat)
    # UAT postgres is exposed on the host, so psql can reach it directly.
    HOST=72.60.206.59; PORT=5432; USER=zodudb
    export PGPASSWORD='zodu@2025'
    AUTH_DB=retail_auth_service
    RETAIL_DB=retail_restaurant_service
    RESTAURANT_DB=restaurant-service
    CHECKLIST_DB=checklist-service
    CHECKLIST_V2_DB=checklist_v2_service
    EMPLOYEE_DB=employee-service
    ATTENDANCE_DB=attendance-service
    PAYROLL_DB=payroll-service
    ADMIN_DB=admin_service
    FILE_DB=file_service
    PUBLIC_BASE=https://api.myzodu.com
    run_sql() { psql -h "$HOST" -p "$PORT" -U "$USER" -d "$1" -v ON_ERROR_STOP=1 -f "$2"; }
    run_sql_str() { psql -h "$HOST" -p "$PORT" -U "$USER" -d "$1" -v ON_ERROR_STOP=1 -tAc "$2"; }
    run_sql_stdin() { psql -h "$HOST" -p "$PORT" -U "$USER" -d "$1" -v ON_ERROR_STOP=1; }
    ;;
  prod)
    # postgres_prod's port (5433, per docker-compose.prod.yml) is reachable
    # directly on the host, same as UAT's 5432 — no docker exec/SSH needed.
    HOST=72.60.206.59; PORT=5433; USER=zoduprod
    export PGPASSWORD='zodu@2025'
    AUTH_DB=auth_service
    RETAIL_DB=retail_service
    RESTAURANT_DB=restaurant_service
    CHECKLIST_DB=checklist-service
    CHECKLIST_V2_DB=checklist_v2_service
    EMPLOYEE_DB=employee_service
    ATTENDANCE_DB=""   # skipped until employee_service is copied into attendance_service; then set it to attendance_service
    PAYROLL_DB=payroll-service
    ADMIN_DB=admin_service
    FILE_DB=file_service
    PUBLIC_BASE=https://api.zodu.in
    run_sql() { psql -h "$HOST" -p "$PORT" -U "$USER" -d "$1" -v ON_ERROR_STOP=1 -f "$2"; }
    run_sql_str() { psql -h "$HOST" -p "$PORT" -U "$USER" -d "$1" -v ON_ERROR_STOP=1 -tAc "$2"; }
    run_sql_stdin() { psql -h "$HOST" -p "$PORT" -U "$USER" -d "$1" -v ON_ERROR_STOP=1; }
    ;;
  *)
    echo "usage: $0 {local|uat|prod}" >&2
    exit 2
    ;;
esac

ensure_tracking_table() {  # ensure_tracking_table <db>
  run_sql_str "$1" "
    CREATE TABLE IF NOT EXISTS tbl_schema_migrations (
        migration_file VARCHAR(255) PRIMARY KEY,
        applied_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  " > /dev/null
}

already_applied() {  # already_applied <db> <path> -> exit 0 if applied
  local result
  result="$(run_sql_str "$1" "SELECT 1 FROM tbl_schema_migrations WHERE migration_file = '$2';")"
  [ "$result" = "1" ]
}

record_applied() {  # record_applied <db> <path>
  run_sql_str "$1" "
    INSERT INTO tbl_schema_migrations (migration_file) VALUES ('$2')
    ON CONFLICT (migration_file) DO UPDATE SET applied_at = CURRENT_TIMESTAMP;
  " > /dev/null
}

apply() {  # apply <db> <path-relative-to-repo-root>
  [ -n "$1" ] || return 0   # app not deployed in this environment
  ensure_tracking_table "$1"

  if already_applied "$1" "$2"; then
    echo
    echo "=== $ENV / $1  <-  $2  (already applied, skipping)"
    return
  fi

  echo
  echo "=== $ENV / $1  <-  $2"
  run_sql "$1" "$ROOT/$2"
  record_applied "$1" "$2"
}

# force_apply <db> <path> — like apply(), but always runs the file even if
# tbl_schema_migrations already has a row for it. Every migration file here
# is CREATE OR REPLACE / DROP...IF EXISTS / ADD COLUMN IF NOT EXISTS, so
# re-running is safe. Use this ONLY for a file whose CONTENT changed after it
# was already recorded as applied on an environment — normal new migrations
# should use apply(), not this. Re-records the same path, so a later normal
# apply() call for it still correctly skips.
force_apply() {  # force_apply <db> <path-relative-to-repo-root>
  ensure_tracking_table "$1"
  echo
  echo "=== $ENV / $1  <-  $2  (forced re-apply — content changed since it was first recorded)"
  run_sql "$1" "$ROOT/$2"
  record_applied "$1" "$2"
}

# file-service — tbl_files (every stored file; owning services keep only
# file_id) and tbl_file_access_log. Own file_service database, which must
# already exist, like every other service database above.
apply "$FILE_DB" file-service/migrations/001_files.sql

# admin-service — tbl_admin_users, the admin console's own login table.
# Lives in its own admin_service database, never in AUTH_DB — the admin
# panel's operators are a different concept from customer/business users.
apply "$ADMIN_DB" admin-service/migrations/001_init.sql

# auth-service — invoice settings. The base table first so a database that has
# never had this feature converges to the same shape as one that has.
apply "$AUTH_DB" auth-service/migrations/invoice_settings.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_printer_default_by_type.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_extra_fields.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_theme_color.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_signature_url.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_payment_types_new.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_template.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_pos_behaviours.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_shipping_address.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_copy_types.sql
apply "$AUTH_DB" auth-service/migrations/pos_settings.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_serial_no.sql
apply "$AUTH_DB" auth-service/migrations/pos_settings_invoice_suffix.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_prefix_enabled.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_remove_digit_count.sql
apply "$AUTH_DB" auth-service/migrations/pos_settings_type_prefixes.sql
apply "$AUTH_DB" auth-service/migrations/pos_settings_type_prefix_toggle_suffix.sql
apply "$AUTH_DB" auth-service/migrations/pos_settings_purchase_order_enabled.sql
apply "$AUTH_DB" auth-service/migrations/pos_settings_hold_enabled.sql
apply "$AUTH_DB" auth-service/migrations/pos_settings_screen_type.sql
apply "$AUTH_DB" auth-service/migrations/invoice_prefix_enabled_default_true.sql
apply "$AUTH_DB" auth-service/migrations/pos_settings_kot_print.sql
apply "$AUTH_DB" auth-service/migrations/pos_settings_show_item_image.sql
apply "$AUTH_DB" auth-service/migrations/pos_settings_item_description_vehicle_no.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_watermark_receiver_signature.sql
apply "$AUTH_DB" auth-service/migrations/branch_subscription.sql
apply "$AUTH_DB" auth-service/migrations/invoice_settings_quotation_proforma_terms.sql
# One tbl_invoice_settings row per document type (invoice/quotation/proforma) for
# Retail; the upsert's ON CONFLICT target needs this before the new code serves traffic.
apply "$AUTH_DB" auth-service/migrations/invoice_settings_document_type.sql
# auth-service — company logo on tbl_business. The create-company INSERT names
# this column, so an un-migrated database fails every company create.
apply "$AUTH_DB" auth-service/migrations/business_company_logo_url.sql

# auth-service — tbl_users.login_user, written by the employee "Set User" API.
apply "$AUTH_DB" auth-service/migrations/tbl_users_login_user.sql

# auth-service — branch bank details can be saved with a blank account number
# (stored as NULL), so tbl_bank_details.account_number must be nullable.
apply "$AUTH_DB" auth-service/migrations/bank_details_account_number_nullable.sql

# auth-service — file-service ids for the company logo and invoice images (Phase 2).
apply "$AUTH_DB" auth-service/migrations/file_service_file_ids.sql

# auth-service — refresh-token families (session rows without the token) and
# tbl_security_events (security Phase 2). Apply before the new image serves traffic.
apply "$AUTH_DB" auth-service/migrations/auth_sessions_security_events.sql
apply "$AUTH_DB" auth-service/migrations/owner_admin_role_repair.sql
apply "$AUTH_DB" auth-service/migrations/user_roles_user_zodu_branch_unique.sql

# retail-service / restaurant-service — item description
apply "$RETAIL_DB"     retail-service/migrations/item_description.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/item_description.sql

# retail-service — menu items: Sellable / Raw material column; item_type becomes P = Product, S = Service.
apply "$RETAIL_DB"     retail-service/migrations/menu_item_inventory_type.sql

# restaurant-service — KOT counters, printers, per-counter tickets and print log.
# The order endpoints write tickets after every send, so this must land first.
apply "$RESTAURANT_DB" restaurant-service/migrations/kot_counters_printers.sql
# retail-service — vehicle number on tbl_sales, printed on the invoice's
# Transport Copy (see auth-service/migrations/invoice_settings_copy_types.sql).
apply "$RETAIL_DB" retail-service/migrations/sales_vehicle_no.sql

# retail-service — customer's purchase order no/date on tbl_sales.
apply "$RETAIL_DB" retail-service/migrations/sales_purchase_order.sql
apply "$RETAIL_DB" retail-service/migrations/sales_history_indexes.sql

# retail-service / restaurant-service — sequential purchase/expense/customer
# IDs (tbl_doc_id_seq). customer_id_sequence.sql reuses the counter table
# purchase_expense_id_sequence.sql creates, so that one runs first.
apply "$RETAIL_DB"     retail-service/migrations/purchase_expense_id_sequence.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/purchase_expense_id_sequence.sql

# retail-service — seeds tbl_doc_id_seq's INV/QUO/PRO counters from existing
# tbl_sales rows. Must run before generateSaleId's tbl_doc_id_seq-based
# numbering is live, or the first new sale/quotation/proforma on any branch
# with sales history regenerates an already-used sale_id and 500s on
# tbl_sales' unique_sale_per_branch constraint.
apply "$RETAIL_DB" retail-service/migrations/sales_doc_sequence_backfill.sql

# retail-service — widens tbl_sales' uniqueness to (sale_id, branch_id,
# sale_type) so Quotation/Proforma prefixes matching Invoice's don't collide.
apply "$RETAIL_DB" retail-service/migrations/sales_id_unique_include_type.sql

apply "$RETAIL_DB"     retail-service/migrations/customer_id_sequence.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/customer_id_sequence.sql

# tbl_purchase.purchase_id / tbl_expense.expense_id were globally unique
# (tbl_expense.expense_id was literally the PK) instead of scoped per
# zodu_id, causing spurious duplicate-key errors the moment two tenants
# shared a branch code. Must run before any new purchase/expense insert
# collides — see the migration file for full detail on the PK swap.
apply "$RETAIL_DB"     retail-service/migrations/purchase_expense_id_tenant_scoped_unique.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/purchase_expense_id_tenant_scoped_unique.sql

# Stock Check off means "sell anyway", so a sale may take stock below zero.
# chk_stock_non_negative rejected that UPDATE and failed the whole sale.
apply "$RETAIL_DB"     retail-service/migrations/inventory_allow_negative_stock.sql


# retail-service / restaurant-service — covering indexes for the expense
# reports (date-wise, category-wise). CREATE INDEX CONCURRENTLY: psql -f runs
# each statement in autocommit (no wrapping transaction), which CONCURRENTLY
# requires — do not add --single-transaction to run_sql.
apply "$RETAIL_DB"     retail-service/migrations/expense_report_indexes.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/expense_report_indexes.sql

# fn_purge_branch(zodu_id, branch_id) per database — hard-deletes every row
# scoped to one branch, called by auth-service's delete-branch orchestrator
# (auth-service/src/services/auth-service.js DeleteBranch). Independent per
# database, no ordering dependency between them.
#
# auth-service/migrations/branch_purge_function.sql was revised on
# 2026-09-17 (removed a tbl_users/tbl_user_sessions delete that violated
# tbl_user_companies_user_id_fkey whenever the user still had access to any
# other company — users are a company-level concept, only fn_purge_company
# should ever delete tbl_users), AFTER already being recorded as applied on
# some environments — force_apply so it actually re-runs there instead of
# `apply` silently skipping it and leaving the broken function in place.
apply "$AUTH_DB" auth-service/migrations/branch_purge_function_25092026.sql
apply "$RETAIL_DB"     retail-service/migrations/branch_purge_function.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/branch_purge_function.sql
apply "$EMPLOYEE_DB"   employee-service/migrations/branch_purge_function.sql
apply "$PAYROLL_DB"    payroll-service/migrations/branch_purge_function.sql
apply "$CHECKLIST_DB"  checklist-service/migrations/branch_purge_function.sql

# fn_purge_company(zodu_id) per database — hard-deletes every row scoped to
# an entire company across ALL its branches at once, called by auth-service's
# delete-company orchestrator (auth-service/src/services/auth-service.js
# DeleteCompany). Superset of fn_purge_branch; independent per database.
apply "$AUTH_DB"       auth-service/migrations/company_purge_function.sql
apply "$RETAIL_DB"     retail-service/migrations/company_purge_function.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/company_purge_function_23092026.sql
apply "$EMPLOYEE_DB"   employee-service/migrations/company_purge_function.sql
apply "$PAYROLL_DB"    payroll-service/migrations/company_purge_function.sql
apply "$CHECKLIST_DB"  checklist-service/migrations/company_purge_function.sql
# checklist-service — tbl_checklist_attachments.file_url allows NULL, so removing the
# last file of a checklist no longer violates the not-null constraint.
apply "$CHECKLIST_DB"  checklist-service/migrations/attachments_file_url_nullable_26102026.sql
# checklist-service — recurring tasks: tbl_checklist_instances.due_date / completed_at,
# date indexes, and generate_checklist_instances() (called nightly by the service's
# scheduler). Must be applied before deploying the matching checklist-service build.
apply "$CHECKLIST_DB"  checklist-service/migrations/recurring_instances_26102026.sql
# checklist-service — checklist codes become CH-001 (was CHECKLIST-001), numbered per
# zodu + branch; the unique index gains branch_id to match.
apply "$CHECKLIST_DB"  checklist-service/migrations/checklist_code_ch_prefix_26102026.sql

# employee-service — tbl_employees was unique on (user_id, zodu_id) and
# (employee_code, zodu_id), i.e. one employee row per user per company and
# company-wide employee-code numbering. Both widened to include branch_id so
# AddBranch can seed a separate Admin employee row per branch (auth-service's
# AddBranch, POST /api/branch/add) and every branch's first employee starts
# at EMP001 instead of continuing the company's running number.
apply "$EMPLOYEE_DB" employee-service/migrations/employee_unique_per_branch.sql
apply "$EMPLOYEE_DB" employee-service/migrations/employee_code_unique_per_branch.sql

# restaurant-service — seeds tbl_doc_id_seq's 'ORD' counter from existing
# tbl_orders rows. Must run before generatePublicOrderNo's tbl_doc_id_seq-
# based numbering is live, or the first new order on any branch with order
# history restarts at 001 and collides with tbl_orders'
# uq_orders_branch_public_no constraint.
apply "$RESTAURANT_DB" restaurant-service/migrations/orders_doc_sequence_backfill.sql

# restaurant-service — kot_counter.sql (an earlier, one-day pass at KOT
# counters, tbl_kot_counter singular) is superseded by kot_counters_printers.sql
# above (tbl_kot_counters plural) and is deliberately NOT applied here any
# more — see kot_counter_id_fk_fix.sql and kot_counter_drop_legacy.sql below,
# which clean up the one environment (local, historically) that ran it before
# the mistake was caught.
apply "$RESTAURANT_DB" restaurant-service/migrations/kot_counter_id_fk_fix.sql
# Drops the dead tbl_kot_counter (singular) table/trigger/function on any
# database that had already run kot_counter.sql; a no-op everywhere else.
apply "$RESTAURANT_DB" restaurant-service/migrations/kot_counter_drop_legacy.sql

# restaurant-service — fn_next_kot_no scopes KOT ticket numbers to one order
# (resets to 1 per order) instead of running for the whole branch/day, plus
# a trigger that purges an order's KOT tickets once it's finalized.
apply "$RESTAURANT_DB" restaurant-service/migrations/kot_ticket_no_per_order.sql
# restaurant-service — seeds default tbl_kot_settings rows for every branch
# that already has a menu or an order, matching kot-repo.js's DEFAULT_SETTINGS.
apply "$RESTAURANT_DB" restaurant-service/migrations/kot_settings_backfill_defaults.sql

# restaurant-service — kot_order_status on tbl_orders, tracks the kitchen
# order status on the finalized order.
apply "$RESTAURANT_DB" restaurant-service/migrations/orders_kot_order_status.sql

# restaurant-service — tbl_kot_list.table_no allows NULL, since non-Dine-In
# orders (Takeaway/Delivery) have no table and createKOT inserts NULL for them.
apply "$RESTAURANT_DB" restaurant-service/migrations/kot_list_table_no_nullable_1809202607.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/kot_list_public_order_no_2209202607.sql
# restaurant-service — tbl_kot_list.status becomes 'P' pending / 'C' completed (was
# 'Pending'), set per item by the KDS item modal's "Mark Ready".
apply "$RESTAURANT_DB" restaurant-service/migrations/kot_list_status_25102026.sql

# retail + restaurant — default units + GST rates for a new branch, seeded
# DB-side via seed_branch_defaults(). Unique indexes make it idempotent.
apply "$RETAIL_DB"     retail-service/migrations/branch_default_units_gst_new.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/branch_default_units_gst_new.sql

# retail + restaurant — tbl_gst_state_code, global GST state code master
# (GSTIN prefix -> state), seeded with the official list. Upsert, re-runnable.
apply "$RETAIL_DB"     retail-service/migrations/gst_state_code.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/gst_state_code.sql

# retail + restaurant — tbl_gst becomes ONE common rate list (no zodu_id/branch_id).
# Duplicate per-branch rows are merged and tbl_menu_items is re-pointed at the kept
# row, so this must run together with the matching service deploy. The replacement
# seed/purge functions follow immediately: the purge functions would error once
# tbl_gst has no zodu_id/branch_id, so they are applied right after it.
apply "$RETAIL_DB"     retail-service/migrations/gst_common_table.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/gst_common_table.sql
apply "$RETAIL_DB"     retail-service/migrations/branch_default_units_24102026.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/branch_default_units_24102026.sql
apply "$RETAIL_DB"     retail-service/migrations/branch_purge_function_24102026.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/branch_purge_function_24102026.sql
apply "$RETAIL_DB"     retail-service/migrations/company_purge_function_24102026.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/company_purge_function_24102026.sql

# retail + restaurant — tbl_hsn_master: HSN code -> description lookup (12.6k rows) for
# the HSN-wise GST report. Static reference data, upsert, re-runnable.
apply "$RETAIL_DB"     retail-service/migrations/hsn_master.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/hsn_master.sql

# retail — sale return / credit note: return_type + adjusted/refund_due/refunded
# split on tbl_sale_returns, and tbl_sale_return_payment for refund instalments.
apply "$RETAIL_DB"     retail-service/migrations/sale_return_refund.sql

# retail — taxable_amount / cgst / sgst on tbl_sale_return_items (backfilled
# from the original sale lines) so returns show the same tax split as invoices.
apply "$RETAIL_DB"     retail-service/migrations/sale_return_item_tax_split.sql

# retail — discount_amount on tbl_sale_returns / tbl_sale_return_items so a return
# credits only what the customer paid after line and order-level discounts.
apply "$RETAIL_DB"     retail-service/migrations/sale_return_discount.sql

# retail + restaurant — purchase returns / debit notes: tbl_purchase_returns, its items and the
# refunds received from the vendor.
apply "$RETAIL_DB"     retail-service/migrations/purchase_return.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/purchase_return.sql

# retail + restaurant — return / note numbers from the document they are against
# (RET/, CN/, DN/ + invoice or purchase id): wider return_id, sale return numbers
# unique per company + branch.
apply "$RETAIL_DB"     retail-service/migrations/return_ids_from_document.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/return_ids_from_document.sql

# retail + restaurant — stock history shows the document's own date (invoice / purchase /
# return date) instead of when the ledger row was written: tbl_stock_ledger.event_at, kept
# up to date by triggers, plus its indexes and a batched backfill. Uses CREATE INDEX
# CONCURRENTLY and a COMMITting procedure, so run_sql must NOT use --single-transaction.
# Must be applied BEFORE the new images serve traffic (the history query reads event_at).
apply "$RETAIL_DB"     retail-service/migrations/stock_ledger_event_at.sql
apply "$RESTAURANT_DB" restaurant-service/migrations/stock_ledger_event_at.sql
# restaurant-service — drops tbl_kot_list's FK to tbl_tmp_orders. createKOT
# now also runs for Takeaway/Delivery orders, which never get a tbl_tmp_orders
# row (they write straight to tbl_orders), so the FK 500s on every such insert.

# employee-service — registered faces for face-recognition attendance
# (POST /api/employees/:id/face, POST /api/attendance/face).
apply "$EMPLOYEE_DB" employee-service/migrations/employee_faces.sql

# employee-service — documents keep a file-service file_id (Phase 2).
apply "$EMPLOYEE_DB" employee-service/migrations/file_service_file_ids.sql

# attendance-service — only the attendance app's APIs (employees, attendance). Its database is a
# restore of the employee-service backup, so these three are normally already in it; they are
# idempotent (DROP ... IF EXISTS / IF NOT EXISTS / ADD COLUMN IF NOT EXISTS), so running them
# once more is a harmless no-op and just records them under the attendance-service/ path.
apply "$ATTENDANCE_DB" attendance-service/migrations/employee_unique_per_branch.sql
apply "$ATTENDANCE_DB" attendance-service/migrations/employee_code_unique_per_branch.sql
apply "$ATTENDANCE_DB" attendance-service/migrations/file_service_file_ids.sql
# Leave + holidays (tbl_leave_types / tbl_leave_requests / tbl_holidays, default leave types per
# branch, tbl_attendance.leave_request_id).
apply "$ATTENDANCE_DB" attendance-service/migrations/leave_management_04122026.sql
# Leave Settings → Leave Types: paid / carry forward / encashment / applicability / effective-from
# columns on tbl_leave_types (needs leave_management_04122026.sql first).
apply "$ATTENDANCE_DB" attendance-service/migrations/leave_types_settings.sql
# Parameters: the global table behind dropdown values (tbl_parameters), seeded with the accrual frequencies.
apply "$ATTENDANCE_DB" attendance-service/migrations/parameters.sql
# Leave Settings → Leave Types: accrual frequency, carry forward / encashment options (needs the two files above).
apply "$ATTENDANCE_DB" attendance-service/migrations/leave_type_rules.sql
# Settings → Attendance Settings: tbl_attendance_settings (one JSON row per branch per tab).
apply "$ATTENDANCE_DB" attendance-service/migrations/attendance_settings.sql
# Attendance Settings applied to punches: method, late / early-out / worked / overtime / day result on tbl_attendance.
apply "$ATTENDANCE_DB" attendance-service/migrations/attendance_punch_results.sql
# Shift Allocation Engine → Shift Templates: tbl_shift_templates.
apply "$ATTENDANCE_DB" attendance-service/migrations/shift_templates.sql
# Leave → Holidays: 'Restricted Holiday' type and applicable_to / department_ids on tbl_holidays.
apply "$ATTENDANCE_DB" attendance-service/migrations/holidays_settings.sql
# Team dashboard (GET /api/attendance/dashboard/team): covering index on tbl_attendance, partial index on
# active employees, partial index on Pending leave requests (needs leave_management_04122026.sql first).
apply "$ATTENDANCE_DB" attendance-service/migrations/team_dashboard_indexes.sql
# fn_purge_branch / fn_purge_company for the leave tables, tbl_leave_policies and tbl_shift_templates (was
# leave_shift_purge_functions.sql; renamed so it runs once more with the leave policies added). REPLACES the
# earlier versions; keep it last.
apply "$ATTENDANCE_DB" attendance-service/migrations/leave_shift_policy_purge_functions.sql
# Employees moved to employee-service: drops the FKs / trigger on the local tbl_employees and re-creates the purge
# functions without the employee tables. Keep it after leave_shift_policy_purge_functions.sql (it replaces them again).
# Then the local employee tables are dropped (employees live in employee-service now; DESTRUCTIVE: back up first).
apply "$ATTENDANCE_DB" attendance-service/migrations/employees_moved_to_employee_service.sql
apply "$ATTENDANCE_DB" attendance-service/migrations/drop_local_employee_tables.sql
# Shift Allocation Engine → Shift Rotation: tbl_shift_rotations + tbl_shift_rotation_days (needs shift_templates.sql).
apply "$ATTENDANCE_DB" attendance-service/migrations/shift_rotations.sql
# Shift Allocation Engine → Schedule Shifts: tbl_shift_assignments (needs shift_templates.sql and shift_rotations.sql).
apply "$ATTENDANCE_DB" attendance-service/migrations/shift_assignments.sql
# fn_purge_branch / fn_purge_company with the shift rotations added (REPLACES the earlier versions; keep it last).
apply "$ATTENDANCE_DB" attendance-service/migrations/shift_rotations_purge_functions.sql
# Leave Policy screen removed: purge functions without tbl_leave_policies, then DROP TABLE (DESTRUCTIVE; keep it last).
apply "$ATTENDANCE_DB" attendance-service/migrations/drop_leave_policies.sql
# Attendance → Regularize: tbl_attendance_regularizations + purge functions that include it (REPLACES the previous ones; keep it last).
apply "$ATTENDANCE_DB" attendance-service/migrations/regularizations.sql
# Monthly Request Limit: index on (employee_id, applied_at) for tbl_attendance_regularizations.
apply "$ATTENDANCE_DB" attendance-service/migrations/regularizations_monthly_limit_index.sql
# Leave balances: tbl_leave_balances (stored used / pending / carried-in per employee, leave type and period) and
# fn_leave_accrued (days earned so far). Needs leave_management_04122026.sql and leave_type_rules.sql.
apply "$ATTENDANCE_DB" attendance-service/migrations/leave_balances.sql
# Where the phone was at each check-in / check-out: check_in/out_latitude + _longitude on tbl_attendance.
apply "$ATTENDANCE_DB" attendance-service/migrations/attendance_punch_location.sql

# Older rows were written before PUBLIC_FILE_BASE_URL existed, so they carry
# whatever origin the code defaulted to at the time (myzodu.com, zodu.in, ...).
# Repoint every stored file URL at this environment's public origin: swap the
# scheme+host, keep the /auth/file/<key> path. Idempotent — rows already on
# $PUBLIC_BASE are excluded, so re-running changes nothing.
# employee-service — index for checklist-v2's incremental directory sync
# (GET /internal/employees/directory?updated_since=…).
apply "$EMPLOYEE_DB" employee-service/migrations/employees_directory_index.sql

# checklist-v2-service — schema ckl in its own checklist_v2_service database,
# which must already exist (one-time, by hand: checklist-v2-service/db/bootstrap.sql).
# In order; every file is re-runnable.
for f in V001__schema V002__recurrence_functions V003__generation V004__notifications V005__rules V006__scheduler V007__purge_and_grants V008__shared_runs V009__company_categories V010__remind_late_runs V011__company_settings V012__deleted_checklist_runs V013__item_cannot_do V014__task_sub_statuses V015__task_files V016__checklist_attachments V017__shared_specific_runs V018__reporting_managers; do
  apply "$CHECKLIST_V2_DB" "checklist-v2-service/migrations/$f.sql"
done

echo
echo "=== $ENV / $AUTH_DB  <-  repoint file URLs to $PUBLIC_BASE"
run_sql_stdin "$AUTH_DB" <<SQL
UPDATE tbl_invoice_settings
   SET signature_url = regexp_replace(signature_url, '^https?://[^/]+', '$PUBLIC_BASE')
 WHERE signature_url ~ '^https?://'
   AND signature_url NOT LIKE '$PUBLIC_BASE/%';

UPDATE tbl_business
   SET company_logo_url = regexp_replace(company_logo_url, '^https?://[^/]+', '$PUBLIC_BASE')
 WHERE company_logo_url ~ '^https?://'
   AND company_logo_url NOT LIKE '$PUBLIC_BASE/%';
SQL

echo
echo "=== verification ==="
run_sql_stdin "$AUTH_DB" <<'SQL'
SELECT 'invoice settings columns present: ' || count(*) || '/20'
FROM information_schema.columns
WHERE table_name = 'tbl_invoice_settings'
  AND column_name IN ('invoice_start_number','invoice_prefix_enabled','show_item_id','show_description',
                      'show_customer_details','show_tax_details','show_payment_details','show_bank_details',
                      'show_signature','show_shipping_address','show_serial_no','show_terms_conditions','terms_conditions','show_notes','notes',
                      'invoice_theme_color','signature_url','payment_types','invoice_copy_types','invoice_template');
SELECT 'invoice_digit_count removed: ' || count(*) || '/0'
FROM information_schema.columns
WHERE table_name = 'tbl_invoice_settings' AND column_name = 'invoice_digit_count';
SELECT 'tbl_business.company_logo_url present: ' || count(*) || '/1'
FROM information_schema.columns
WHERE table_name = 'tbl_business' AND column_name = 'company_logo_url';
SELECT 'tbl_pos_settings columns present: ' || count(*) || '/18'
FROM information_schema.columns
WHERE table_name = 'tbl_pos_settings' AND column_name IN ('pos_types','default_pos_type','invoice_suffix','invoice_suffix_enabled',
                      'quotation_prefix','proforma_prefix','quotation_prefix_enabled','proforma_prefix_enabled',
                      'quotation_suffix','quotation_suffix_enabled','proforma_suffix','proforma_suffix_enabled',
                      'purchase_order_enabled','hold_enabled','pos_screen_type','kot_print_enabled',
                      'item_description_enabled','vehicle_no_enabled');
SQL

for db in "$RETAIL_DB" "$RESTAURANT_DB"; do
  run_sql_stdin "$db" <<SQL
SELECT '$db description on: ' || COALESCE(string_agg(table_name, ', ' ORDER BY table_name), '(none)')
FROM information_schema.columns
WHERE column_name = 'description'
  AND table_name IN ('tbl_menu_items','tbl_sale_items','tbl_sale_return_items');
SQL
done

run_sql_stdin "$RETAIL_DB" <<'SQL'
SELECT 'tbl_sales.vehicle_no present: ' || count(*) || '/1'
FROM information_schema.columns
WHERE table_name = 'tbl_sales' AND column_name = 'vehicle_no';
SELECT 'tbl_sales purchase_order columns present: ' || count(*) || '/2'
FROM information_schema.columns
WHERE table_name = 'tbl_sales' AND column_name IN ('purchase_order_no','purchase_order_date');
SELECT 'tbl_sales unique_sale_per_branch_type present: ' || count(*) || '/1'
FROM pg_constraint WHERE conname = 'unique_sale_per_branch_type';
SQL

for db in "$RETAIL_DB" "$RESTAURANT_DB"; do
  run_sql_stdin "$db" <<SQL
SELECT '$db tbl_doc_id_seq present: ' || count(*) || '/1'
FROM information_schema.tables
WHERE table_name = 'tbl_doc_id_seq';
SELECT '$db tbl_gst_state_code rows: ' || count(*) || '/38'
FROM tbl_gst_state_code;
SQL
done

echo
echo "done — $ENV migrated"
