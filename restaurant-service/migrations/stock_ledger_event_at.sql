-- Stock history shows the DOCUMENT's date, not the moment the ledger row was written.
-- (Restaurant version: sales are tbl_orders, no sale returns, orders are not edited
--  after billing -- the sync trigger is still there in case order_date/time changes.)
--
-- tbl_stock_ledger.created_at is when the row was written; a purchase or return can be
-- back-dated, so the history showed the wrong day. event_at is the date the user should
-- see, kept on the ledger row so the history is a plain indexed read (no joins just to
-- get a date, and the newest page comes straight off the index).
--
--   ledger type                              event_at
--   sale, quotation_converted_to_sale        tbl_orders.order_date + order_time
--   purchase                                 tbl_purchase.purchase_date + created_at::time
--   PURCHASE_RETURN                          tbl_purchase_returns.return_date + created_at::time
--   everything else (cancels, edits, ...)    created_at -- they really happened then
--   (a missing order_time falls back to the order's created_at::time; purchases and
--    purchase returns have no time column of their own)
--
-- Kept in step by triggers, so none of the ledger writers need to know about it:
--   * BEFORE INSERT on tbl_stock_ledger fills event_at for every new row.
--   * AFTER UPDATE of the document's date/time columns re-stamps its ledger rows. It
--     only fires when a date/time value actually changes (KOT / status / payment
--     updates on tbl_orders pay nothing).
--
-- HOW TO RUN: psql / DBeaver in AUTO-COMMIT (CONCURRENTLY and the batched backfill
-- COMMIT cannot run inside a transaction block). Safe to re-run. Needs PostgreSQL 11+.
-- ORDER: run this whole file FIRST, then deploy the code that reads event_at.

-- 1. Column (nullable, no default: metadata-only, instant, no table rewrite) -------
ALTER TABLE tbl_stock_ledger ADD COLUMN IF NOT EXISTS event_at timestamp;

-- 2. New ledger rows ------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_stock_ledger_set_event_at() RETURNS trigger AS $$
BEGIN
  IF NEW.event_at IS NULL THEN
    NEW.event_at := COALESCE(
      CASE
        WHEN NEW.transaction_type IN ('sale', 'quotation_converted_to_sale') THEN
          (SELECT o.order_date + COALESCE(o.order_time, o.created_at::time)
             FROM tbl_orders o
            WHERE o.api_order_id = NEW.reference_id
              AND o.zodu_id = NEW.zodu_id AND o.branch_id = NEW.branch_id)
        WHEN NEW.transaction_type = 'purchase' THEN
          (SELECT p.purchase_date + p.created_at::time
             FROM tbl_purchase p WHERE p.id = NEW.reference_id)
        WHEN NEW.transaction_type = 'PURCHASE_RETURN' THEN
          (SELECT r.return_date + r.created_at::time
             FROM tbl_purchase_returns r WHERE r.return_uuid = NEW.reference_id)
      END,
      NEW.created_at::timestamp,
      LOCALTIMESTAMP
    );
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_stock_ledger_event_at ON tbl_stock_ledger;
CREATE TRIGGER trg_stock_ledger_event_at
  BEFORE INSERT ON tbl_stock_ledger
  FOR EACH ROW EXECUTE FUNCTION trg_stock_ledger_set_event_at();

-- 3. Document date edited -> re-stamp its ledger rows --------------------------
CREATE OR REPLACE FUNCTION trg_orders_sync_ledger_event_at() RETURNS trigger AS $$
BEGIN
  UPDATE tbl_stock_ledger
     SET event_at = NEW.order_date + COALESCE(NEW.order_time, NEW.created_at::time)
   WHERE reference_id = NEW.api_order_id
     AND zodu_id = NEW.zodu_id AND branch_id = NEW.branch_id
     AND transaction_type IN ('sale', 'quotation_converted_to_sale');
  RETURN NULL;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_orders_ledger_event_at ON tbl_orders;
CREATE TRIGGER trg_orders_ledger_event_at
  AFTER UPDATE OF order_date, order_time ON tbl_orders
  FOR EACH ROW
  WHEN (OLD.order_date IS DISTINCT FROM NEW.order_date OR OLD.order_time IS DISTINCT FROM NEW.order_time)
  EXECUTE FUNCTION trg_orders_sync_ledger_event_at();

CREATE OR REPLACE FUNCTION trg_purchase_sync_ledger_event_at() RETURNS trigger AS $$
BEGIN
  UPDATE tbl_stock_ledger
     SET event_at = NEW.purchase_date + NEW.created_at::time
   WHERE reference_id = NEW.id
     AND transaction_type = 'purchase';
  RETURN NULL;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_purchase_ledger_event_at ON tbl_purchase;
CREATE TRIGGER trg_purchase_ledger_event_at
  AFTER UPDATE OF purchase_date ON tbl_purchase
  FOR EACH ROW
  WHEN (OLD.purchase_date IS DISTINCT FROM NEW.purchase_date)
  EXECUTE FUNCTION trg_purchase_sync_ledger_event_at();

CREATE OR REPLACE FUNCTION trg_purchase_returns_sync_ledger_event_at() RETURNS trigger AS $$
BEGIN
  UPDATE tbl_stock_ledger
     SET event_at = NEW.return_date + NEW.created_at::time
   WHERE reference_id = NEW.return_uuid
     AND transaction_type = 'PURCHASE_RETURN';
  RETURN NULL;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_purchase_returns_ledger_event_at ON tbl_purchase_returns;
CREATE TRIGGER trg_purchase_returns_ledger_event_at
  AFTER UPDATE OF return_date ON tbl_purchase_returns
  FOR EACH ROW
  WHEN (OLD.return_date IS DISTINCT FROM NEW.return_date)
  EXECUTE FUNCTION trg_purchase_returns_sync_ledger_event_at();

-- 4. Indexes ----------------------------------------------------------------------
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_ledger_item_event
  ON tbl_stock_ledger (zodu_id, branch_id, item_uuid, event_at DESC, ledger_id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_ledger_reference
  ON tbl_stock_ledger (reference_id);

-- 5. Backfill existing rows, 10k at a time, committing between batches -------------
CREATE OR REPLACE PROCEDURE tmp_backfill_stock_ledger_event_at() AS $$
DECLARE n integer;
BEGIN
  LOOP
    WITH batch AS (
      SELECT l.ctid AS cid, l.transaction_type, l.reference_id, l.created_at,
             l.zodu_id, l.branch_id
        FROM tbl_stock_ledger l
       WHERE l.event_at IS NULL
       LIMIT 10000
         FOR UPDATE SKIP LOCKED
    ), calc AS (
      SELECT b.cid,
             COALESCE(
               o.order_date + COALESCE(o.order_time, o.created_at::time),
               p.purchase_date + p.created_at::time,
               pr.return_date + pr.created_at::time,
               b.created_at::timestamp,
               LOCALTIMESTAMP
             ) AS ev
        FROM batch b
        LEFT JOIN tbl_orders o ON o.api_order_id = b.reference_id
             AND o.zodu_id = b.zodu_id AND o.branch_id = b.branch_id
             AND b.transaction_type IN ('sale', 'quotation_converted_to_sale')
        LEFT JOIN tbl_purchase p ON p.id = b.reference_id
             AND b.transaction_type = 'purchase'
        LEFT JOIN tbl_purchase_returns pr ON pr.return_uuid = b.reference_id
             AND b.transaction_type = 'PURCHASE_RETURN'
    )
    UPDATE tbl_stock_ledger l
       SET event_at = c.ev
      FROM calc c
     WHERE l.ctid = c.cid AND l.event_at IS NULL;

    GET DIAGNOSTICS n = ROW_COUNT;
    EXIT WHEN n = 0;
    COMMIT;
  END LOOP;
END
$$ LANGUAGE plpgsql;

CALL tmp_backfill_stock_ledger_event_at();
DROP PROCEDURE tmp_backfill_stock_ledger_event_at();

ANALYZE tbl_stock_ledger;

-- Check (expect 0):  SELECT count(*) FROM tbl_stock_ledger WHERE event_at IS NULL;
