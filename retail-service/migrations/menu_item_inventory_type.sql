-- tbl_menu_items.inventory: S = Sellable, R = Raw material.
-- item_type changes meaning at the same time: it was S = Product, P = Service,
-- and is now P = Product, S = Service, so the stored values are swapped.
--
-- Safe to re-run: both happen only while the column does not exist yet, so the
-- swap can never be applied twice.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'tbl_menu_items' AND column_name = 'inventory'
  ) THEN
    ALTER TABLE tbl_menu_items
      ADD COLUMN inventory VARCHAR(1) NOT NULL DEFAULT 'S'
      CONSTRAINT chk_menu_items_inventory CHECK (inventory IN ('S', 'R'));

    UPDATE tbl_menu_items
    SET item_type = CASE item_type
          WHEN 'S' THEN 'P'
          WHEN 'product' THEN 'P'
          WHEN 'P' THEN 'S'
          WHEN 'service' THEN 'S'
          ELSE item_type
        END;
  END IF;
END $$;
