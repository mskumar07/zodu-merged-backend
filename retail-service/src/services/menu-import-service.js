// Bulk menu upload from Excel (POST /api/products/upload-excel).
// The company and branch are the request's checked ones; a sheet that names
// another is refused. All rows are saved in one transaction, or none.

const XLSX = require("xlsx");
const conn = require("../database/connection");
const repository = require("../repository/menu-repo");
const { createSchema } = require("../schema/retail-schema");

// Rows per insert statement.
const BATCH_SIZE = 2000;
const MAX_ERRORS = 50;

const NUMBERS = ["category_id", "unit", "mrp", "sell_price", "purchase_price", "gst_type", "opening_stock", "reorder_level"];
const TEXTS = ["item_id", "item_name", "item_type", "inventory", "description", "item_description", "sku", "barcode", "hsn_code", "item_img"];

const blank = (v) => v === undefined || v === null || String(v).trim() === "";

// One sheet row → the fields of createSchema. Other columns are ignored.
function toItem(row, tenant) {
  const item = { zodu_id: tenant.zodu_id, branch_id: tenant.branch_id };

  for (const key of TEXTS) {
    if (!blank(row[key])) item[key] = String(row[key]).trim();
  }

  const source = {
    ...row,
    opening_stock: row.opening_stock ?? row.available_qty,
  };
  for (const key of NUMBERS) {
    // "1,300.00" typed as text is still a number.
    if (!blank(source[key])) item[key] = String(source[key]).replace(/,/g, "").trim();
  }

  if (!item.item_img && !blank(row.img_url)) item.item_img = String(row.img_url).trim();
  item.item_type = item.item_type || "P"; // Product
  if (item.inventory) item.inventory = item.inventory.toUpperCase();
  item.tax_incl_type = ["true", "yes", "1", "inclusive"].includes(String(row.tax_incl_type ?? "").trim().toLowerCase());

  return item;
}

const otherThan = (value, expected) =>
  !blank(value) && String(value).trim().toUpperCase() !== String(expected).toUpperCase();

function parseRows(buffer, tenant) {
  const workbook = XLSX.read(buffer, { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);

  const items = [];
  const errors = [];
  const seen = new Set();

  rows.forEach((row, index) => {
    const rowNumber = index + 2; // row 1 is the header
    const fail = (message) => errors.push({ row: rowNumber, message });

    if (otherThan(row.zodu_id, tenant.zodu_id)) return fail(`zodu_id ${row.zodu_id} is not your company`);
    if (otherThan(row.branch_id, tenant.branch_id)) return fail(`branch_id ${row.branch_id} is not the selected branch`);

    const { error, value } = createSchema.validate(toItem(row, tenant), { abortEarly: false });
    if (error) return fail(error.details.map((d) => d.message).join(", "));

    if (seen.has(value.item_id)) return fail(`item_id ${value.item_id} is repeated in the file`);
    seen.add(value.item_id);
    items.push(value);
  });

  return { items, errors };
}

// → { success, message, inserted, inventoryProcessed, skipped } or { success: false, message, errors }
async function importMenuItems(buffer, tenant) {
  if (!tenant.branch_id) return { success: false, message: "Select a branch before uploading" };

  const { items, errors } = parseRows(buffer, tenant);
  if (errors.length) {
    return {
      success: false,
      message: `Nothing was saved: ${errors.length} row(s) have errors`,
      errors: errors.slice(0, MAX_ERRORS),
    };
  }
  if (!items.length) return { success: false, message: "Excel is empty" };

  const client = await conn.connect();
  try {
    await client.query("BEGIN");

    // Items the branch already has are left as they are.
    const { rows } = await client.query(
      `SELECT item_id FROM tbl_menu_items
       WHERE zodu_id = $1 AND branch_id = $2 AND item_id = ANY($3)`,
      [tenant.zodu_id, tenant.branch_id, items.map((i) => i.item_id)]
    );
    const existing = new Set(rows.map((r) => r.item_id));
    const fresh = items.filter((i) => !existing.has(i.item_id));

    for (let i = 0; i < fresh.length; i += BATCH_SIZE) {
      await repository.createMenuItemsBulk(client, fresh.slice(i, i + BATCH_SIZE));
    }

    await client.query("COMMIT");

    return {
      success: true,
      message: "Products and inventory uploaded successfully",
      inserted: fresh.length,
      inventoryProcessed: fresh.length,
      skipped: [...existing],
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { importMenuItems };
