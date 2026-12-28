const conn = require('../database/connection');

// Retail companies keep one tbl_invoice_settings row per document type; every
// other business type (Restaurant) has only the 'invoice' row.
const INVOICE_DOC_TYPES = ['invoice', 'quotation', 'proforma'];
exports.INVOICE_DOC_TYPES = INVOICE_DOC_TYPES;

// Seeds a branch's default settings rows in ONE statement — 3 rows for Retail,
// 1 for anything else. Always yields at least the 'invoice' row, even if the
// tbl_business lookup finds nothing. Params: $1 zodu_id, $2 branch_id.
const SEED_INVOICE_SETTINGS_SQL = `
  INSERT INTO tbl_invoice_settings (zodu_id, branch_id, document_type)
  SELECT $1::varchar, $2::varchar, t
  FROM unnest(
    CASE WHEN EXISTS (SELECT 1 FROM tbl_business WHERE zodu_id = $1::varchar AND lower(type) = 'retail')
         THEN ARRAY['invoice','quotation','proforma']
         ELSE ARRAY['invoice']
    END
  ) AS t
  ON CONFLICT (zodu_id, branch_id, document_type) DO NOTHING`;

// All tables (tbl_business, tbl_branch, tbl_address, tbl_bank_details) live in retail_auth_service DB

// ── COMPANY ───────────────────────────────────────────────────────────────────

exports.createCompany = async (data, externalClient = null) => {
  const client = externalClient || await conn.connect();
  const ownsTransaction = !externalClient;
  try {
    if (ownsTransaction) await client.query('BEGIN');

    // 1. address
    let address_id = null;
    const line1 = data.address_line_1 ?? null;
    const line2 = data.address_line_2 ?? null;
    if (line1 || line2 || data.city || data.district || data.state || data.pincode) {
      const r = await client.query(
        `INSERT INTO tbl_address (zodu_id, address_line_1, address_line_2, city, district, state, pincode)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [data.zodu_id, line1, line2, data.city || null, data.district || null, data.state || null, data.pincode || null]
      );
      address_id = r.rows[0].id;
    }

    // 2. bank_details
    let bank_details_id = null;
    if (data.account_number) {
      const r = await client.query(
        `INSERT INTO tbl_bank_details (zodu_id, bank_name, bank_branch, holder_name, account_number, account_type, ifsc_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [data.zodu_id, data.bank_name || null, data.bank_branch || null,
         data.holder_name || null, data.account_number, data.account_type || null, data.ifsc_code || null]
      );
      bank_details_id = r.rows[0].id;
    }

    // 3. tbl_business — subscription/trial tracking lives per-branch in
    //    tbl_subscription now (see createDefaultBranch/createBranch), not here.
    const r = await client.query(
      `INSERT INTO tbl_business
         (zodu_id, business_name, owner_admin_name, mobile_no, mail_id, gst_no, type, address_id, bank_details_id,
          company_logo_url, company_logo_file_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true)
       ON CONFLICT (zodu_id) DO UPDATE
         SET business_name    = EXCLUDED.business_name,
             owner_admin_name = EXCLUDED.owner_admin_name,
             mobile_no        = EXCLUDED.mobile_no,
             mail_id          = EXCLUDED.mail_id,
             gst_no           = EXCLUDED.gst_no,
             type             = COALESCE(EXCLUDED.type, tbl_business.type),
             address_id       = COALESCE(EXCLUDED.address_id, tbl_business.address_id),
             bank_details_id  = COALESCE(EXCLUDED.bank_details_id, tbl_business.bank_details_id),
             company_logo_url = COALESCE(EXCLUDED.company_logo_url, tbl_business.company_logo_url),
             company_logo_file_id = CASE WHEN EXCLUDED.company_logo_url IS NULL
                                         THEN tbl_business.company_logo_file_id
                                         ELSE EXCLUDED.company_logo_file_id END,
             updated_at       = now()
       RETURNING *`,
      [data.zodu_id, data.restaurant_name || data.business_name,
       data.owner_admin_name || null, data.mobile_no || null, data.mail_id || null,
       data.gst_no || null, data.type || data.business_type || null, address_id, bank_details_id,
       data.company_logo_url || null, data.company_logo_file_id || null]
    );

    if (ownsTransaction) await client.query('COMMIT');
    return r.rows[0];
  } catch (err) {
    if (ownsTransaction) await client.query('ROLLBACK');
    throw err;
  } finally {
    if (ownsTransaction) client.release();
  }
};

exports.updateCompany = async (zodu_id, fields) => {
  const client = await conn.connect();
  try {
    await client.query('BEGIN');

    const cur = await client.query(
      `SELECT address_id, bank_details_id FROM tbl_business WHERE zodu_id = $1`, [zodu_id]
    );
    if (!cur.rows[0]) throw new Error('Company not found');
    const { address_id: curAddrId, bank_details_id: curBankId } = cur.rows[0];

    const addressCols = ['address_line_1', 'address_line_2', 'city', 'district', 'state', 'pincode'];
    const bankCols    = ['bank_name', 'bank_branch', 'holder_name', 'account_number', 'account_type', 'ifsc_code'];

    const { clear_address: clearAddress, clear_bank_details: clearBank, ...rest } = fields;

    const addrFields = {}, bankFields = {}, compFields = {};
    for (const [k, v] of Object.entries(rest)) {
      if (addressCols.includes(k))   addrFields[k] = v;
      else if (bankCols.includes(k)) bankFields[k] = v;
      else                           compFields[k]   = v;
    }

    if ('restaurant_name' in compFields) {
      compFields.business_name = compFields.restaurant_name;
      delete compFields.restaurant_name;
    }

    // "Clear" nulls the company's FK, detaches every branch sharing that row, then
    // deletes the row — after the tbl_business UPDATE below, since both tbl_business
    // and tbl_branch reference it.
    let addressRowToDelete = null, bankRowToDelete = null;

    if (clearAddress === true && curAddrId) {
      await client.query(
        `UPDATE tbl_branch SET address_id = NULL, same_as_address = false, updated_at = now()
          WHERE zodu_id = $1 AND address_id = $2`,
        [zodu_id, curAddrId]
      );
      compFields.address_id = null;
      addressRowToDelete = curAddrId;
    }
    if (clearBank === true && curBankId) {
      await client.query(
        `UPDATE tbl_branch SET bank_details_id = NULL, same_as_bank_details = false, updated_at = now()
          WHERE zodu_id = $1 AND bank_details_id = $2`,
        [zodu_id, curBankId]
      );
      compFields.bank_details_id = null;
      bankRowToDelete = curBankId;
    }

    // address update/insert
    if (clearAddress !== true && Object.keys(addrFields).length > 0) {
      if (curAddrId) {
        const keys = Object.keys(addrFields), vals = Object.values(addrFields);
        await client.query(
          `UPDATE tbl_address SET ${keys.map((k,i)=>`${k}=$${i+1}`).join(',')}, updated_at=now() WHERE id=$${keys.length+1}`,
          [...vals, curAddrId]
        );
      } else {
        const r = await client.query(
          `INSERT INTO tbl_address (zodu_id,address_line_1,address_line_2,city,district,state,pincode)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [zodu_id, addrFields.address_line_1||null, addrFields.address_line_2||null,
           addrFields.city||null, addrFields.district||null, addrFields.state||null, addrFields.pincode||null]
        );
        compFields.address_id = r.rows[0].id;
      }
    }
    // bank update/insert
    if (clearBank !== true && Object.keys(bankFields).length > 0 && bankFields.account_number) {
      if (curBankId) {
        const keys = Object.keys(bankFields), vals = Object.values(bankFields);
        await client.query(
          `UPDATE tbl_bank_details SET ${keys.map((k,i)=>`${k}=$${i+1}`).join(',')}, updated_at=now() WHERE id=$${keys.length+1}`,
          [...vals, curBankId]
        );
      } else {
        const r = await client.query(
          `INSERT INTO tbl_bank_details (zodu_id,bank_name,bank_branch,holder_name,account_number,account_type,ifsc_code)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [zodu_id, bankFields.bank_name||null, bankFields.bank_branch||null,
           bankFields.holder_name||null, bankFields.account_number,
           bankFields.account_type||null, bankFields.ifsc_code||null]
        );
        compFields.bank_details_id = r.rows[0].id;
      }
    }

    // business update
    let updated;
    if (Object.keys(compFields).length > 0) {
      const keys = Object.keys(compFields), vals = Object.values(compFields);
      const setQ = [...keys.map((k,i)=>`${k}=$${i+1}`), 'updated_at=now()'].join(',');
      const r = await client.query(
        `UPDATE tbl_business SET ${setQ} WHERE zodu_id=$${keys.length+1} RETURNING *`,
        [...vals, zodu_id]
      );
      updated = r.rows[0];
    } else {
      const r = await client.query(`SELECT * FROM tbl_business WHERE zodu_id=$1`, [zodu_id]);
      updated = r.rows[0];
    }

    // Safe now that neither tbl_business nor any branch references these rows.
    await Promise.all([
      addressRowToDelete && client.query(`DELETE FROM tbl_address WHERE id=$1`, [addressRowToDelete]),
      bankRowToDelete    && client.query(`DELETE FROM tbl_bank_details WHERE id=$1`, [bankRowToDelete]),
    ]);

    await client.query('COMMIT');
    return updated;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

exports.getCompany = async (zodu_id) => {
  console.log("Fetching company for zodu_id:", zodu_id);
  const r = await conn.query(
    `SELECT b.*,
            b.business_name AS restaurant_name,b.type AS business_type,
            a.address_line_1, a.address_line_2,
            a.city, a.district, a.state, a.pincode,
            bd.bank_name, bd.bank_branch, bd.holder_name,
            bd.account_number, bd.account_type, bd.ifsc_code
     FROM tbl_business b
     LEFT JOIN tbl_address     a  ON a.id  = b.address_id
     LEFT JOIN tbl_bank_details bd ON bd.id = b.bank_details_id
     WHERE b.zodu_id = $1`,
    [zodu_id]
  );
  // console.log("Company query result:", r);
  return r.rows[0] || null;
};

exports.findMaxZoduId = async () => {
  const r = await conn.query('SELECT max(zodu_id) FROM tbl_business');
  return r.rows[0];
};

// ── BRANCH ────────────────────────────────────────────────────────────────────

exports.getBranches = async (zodu_id, branch_id = null) => {
  const params = [zodu_id];
  let query = `
    SELECT b.*,
           b.same_as_address, b.same_as_bank_details,
           a.address_line_1, a.address_line_2,
           a.city, a.district, a.state, a.pincode,
           bd.bank_name, bd.bank_branch, bd.holder_name,
           bd.account_number, bd.account_type, bd.ifsc_code,
           s.status AS subscription_status,
           s.plan_code AS subscription_plan_code,
           s.trial_end_date, s.subscription_end_date,
           CASE
             WHEN s.status = 'trial'  AND s.trial_end_date        < now() THEN 'trial_expired'
             WHEN s.status = 'active' AND s.subscription_end_date < now() THEN 'subscription_expired'
             ELSE s.status
           END AS subscription_effective_status,
           CASE WHEN s.status = 'trial'
             THEN GREATEST(0, CEIL(EXTRACT(EPOCH FROM (s.trial_end_date - now())) / 86400))::int
             ELSE NULL
           END AS trial_days_left
    FROM tbl_branch b
    LEFT JOIN tbl_address     a  ON a.id  = b.address_id
    LEFT JOIN tbl_bank_details bd ON bd.id = b.bank_details_id
    LEFT JOIN tbl_subscription s  ON s.zodu_id = b.zodu_id AND s.branch_id = b.branch_id
    WHERE b.zodu_id = $1`;
  if (branch_id) {
    params.push(branch_id);
    query += ` AND b.branch_id = $2`;
  }
  query += ` ORDER BY b.branch_id ASC`;
  const r = await conn.query(query, params);
  return r.rows;
};

// ── SUBSCRIPTION ─────────────────────────────────────────────────────────────

exports.getSubscriptionStatus = async (zodu_id, branch_id) => {
  const r = await conn.query(
    `SELECT status,
            plan_code, trial_start_date, trial_end_date,
            subscription_start_date, subscription_end_date,
            CASE
              WHEN status = 'trial'  AND trial_end_date        < now() THEN 'trial_expired'
              WHEN status = 'active' AND subscription_end_date < now() THEN 'subscription_expired'
              ELSE status
            END AS effective_status,
            GREATEST(0, CEIL(EXTRACT(EPOCH FROM (trial_end_date - now())) / 86400))::int AS trial_days_left
     FROM tbl_subscription
     WHERE zodu_id = $1 AND branch_id = $2`,
    [zodu_id, branch_id]
  );
  return r.rows[0] || null;
};

exports.createDefaultBranch = async ({ branch_id, zodu_id, qr_code_id, branch_name, branch_mobile_no, branch_mail_id }, externalClient = null) => {
  const client = externalClient || await conn.connect();
  const ownsTransaction = !externalClient;
  try {
    if (ownsTransaction) await client.query('BEGIN');

    const { rows } = await client.query(
      `INSERT INTO tbl_branch (branch_id, zodu_id, qr_code_id, branch_name, branch_mobile_no, branch_mail_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [branch_id, zodu_id, qr_code_id || null, branch_name, branch_mobile_no || null, branch_mail_id || null]
    );

    await client.query(SEED_INVOICE_SETTINGS_SQL, [zodu_id, branch_id]);

    await client.query(
      `INSERT INTO tbl_pos_settings (zodu_id, branch_id)
       VALUES ($1, $2)
       ON CONFLICT (zodu_id, branch_id) DO NOTHING`,
      [zodu_id, branch_id]
    );

    // Start this branch's own 14-day free trial
    await client.query(
      `INSERT INTO tbl_subscription (zodu_id, branch_id, status, trial_start_date, trial_end_date)
       VALUES ($1, $2, 'trial', now(), now() + INTERVAL '14 days')
       ON CONFLICT (zodu_id, branch_id) DO NOTHING`,
      [zodu_id, branch_id]
    );

    if (ownsTransaction) await client.query('COMMIT');
    return rows[0] || null;
  } catch (err) {
    if (ownsTransaction) await client.query('ROLLBACK');
    throw new Error('Unable to create default branch: ' + err.message);
  } finally {
    if (ownsTransaction) client.release();
  }
};

exports.createBranch = async (data) => {
  const client = await conn.connect();
  try {
    await client.query('BEGIN');

    // Always derive the next branch_id (B1, B2, B3, ...) for this company —
    // the frontend never sends one. Locks existing branch rows for this
    // company so two concurrent requests can't both compute the same next id.
    const { rows: maxRows } = await client.query(
      `SELECT branch_id FROM tbl_branch WHERE zodu_id = $1 ORDER BY branch_id DESC LIMIT 1 FOR UPDATE`,
      [data.zodu_id]
    );
    const maxBranchId = maxRows[0]?.branch_id;
    if (!maxBranchId) {
      data.branch_id = 'B1';
    } else {
      const match = maxBranchId.match(/B(\d+)$/);
      const nextNum = match ? parseInt(match[1], 10) + 1 : 1;
      data.branch_id = maxBranchId.replace(/B\d+$/, 'B' + nextNum);
    }

    // Fetch company address+bank for reuse
    const compRes = await client.query(
      `SELECT address_id, bank_details_id FROM tbl_business WHERE zodu_id = $1`, [data.zodu_id]
    );
    const company = compRes.rows[0];

    // ADDRESS
    let address_id = null;
    if (data.use_same_address_as_company && company?.address_id) {
      address_id = company.address_id;
    } else if (data.address_id) {
      address_id = data.address_id;
    } else {
      const line1 = data.address_line_1 ?? null;
      const city  = data.branch_city     ?? null;
      const dist  = data.branch_district ?? null;
      const state = data.branch_state    ?? null;
      const pin   = data.branch_pincode  ?? null;
      if (line1 || city || dist || state || pin) {
        const r = await client.query(
          `INSERT INTO tbl_address (zodu_id,address_line_1,address_line_2,city,district,state,pincode)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [data.zodu_id, line1, data.address_line_2??null, city, dist, state, pin]
        );
        address_id = r.rows[0].id;
      }
    }

    // BANK
    let bank_details_id = null;
    if (data.use_same_bank_as_company && company?.bank_details_id) {
      bank_details_id = company.bank_details_id;
    } else if (data.bank_details_id) {
      bank_details_id = data.bank_details_id;
    } else if (data.account_number || data.bank_name || data.holder_name) {
      const r = await client.query(
        `INSERT INTO tbl_bank_details (zodu_id,bank_name,bank_branch,holder_name,account_number,account_type,ifsc_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [data.zodu_id, data.bank_name??null, data.bank_branch??null,
         data.holder_name??null, data.account_number??null,
         data.account_type??null, data.ifsc_code??null]
      );
      bank_details_id = r.rows[0].id;
    }

    // INSERT tbl_branch
    const { rows } = await client.query(
      `INSERT INTO tbl_branch
         (branch_id, zodu_id, branch_name, branch_manager,
          branch_mobile_no, branch_mail_id, branch_image,
          address_id, bank_details_id, qr_code_id,
          same_as_address, same_as_bank_details, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true) RETURNING *`,
      [
        data.branch_id, data.zodu_id,
        data.branch_name ?? null,
        data.branch_manager ?? data.branch_manager_or_admin ?? null,
        data.branch_mobile_no ?? null,
        data.branch_mail_id   ?? null,
        data.branch_image     ?? null,
        address_id, bank_details_id,
        data.qr_code_id ?? null,
        data.use_same_address_as_company ?? data.same_as_address ?? false,
        data.use_same_bank_as_company ?? data.same_as_bank_details ?? false,
      ]
    );

    // ── Seed default invoice settings for this branch ──────────────────────
    await client.query(SEED_INVOICE_SETTINGS_SQL, [data.zodu_id, data.branch_id]);

    // ── Seed default POS settings for this branch ───────────────────────────
    await client.query(
      `INSERT INTO tbl_pos_settings (zodu_id, branch_id)
       VALUES ($1, $2)
       ON CONFLICT (zodu_id, branch_id) DO NOTHING`,
      [data.zodu_id, data.branch_id]
    );

    // Start this branch's own 14-day free trial
    await client.query(
      `INSERT INTO tbl_subscription (zodu_id, branch_id, status, trial_start_date, trial_end_date)
       VALUES ($1, $2, 'trial', now(), now() + INTERVAL '14 days')
       ON CONFLICT (zodu_id, branch_id) DO NOTHING`,
      [data.zodu_id, data.branch_id]
    );

    await client.query('COMMIT');
    return rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw new Error('Unable to create branch: ' + err.message);
  } finally {
    client.release();
  }
};

exports.updateBranch = async (zodu_id, branch_id, fields) => {
  const client = await conn.connect();
  try {
    await client.query('BEGIN');

    const use_same_address_as_company = fields.same_as_address;
    const use_same_bank_as_company    = fields.same_as_bank_details;
    const clearAddress = fields.clear_address === true;
    const clearBank    = fields.clear_bank_details === true;
    delete fields.same_as_address;
    delete fields.same_as_bank_details;
    delete fields.clear_address;
    delete fields.clear_bank_details;

    // Fetch branch's current address_id/bank_details_id AND company's to detect sharing
    const cur = await client.query(
      `SELECT b.address_id, b.bank_details_id,
              c.address_id AS company_address_id, c.bank_details_id AS company_bank_details_id
       FROM tbl_branch b
       JOIN tbl_business c ON c.zodu_id = b.zodu_id
       WHERE b.zodu_id=$1 AND b.branch_id=$2`,
      [zodu_id, branch_id]
    );
    const current = cur.rows[0];

    // true when the branch currently shares the company's row
    const isAddressShared = current?.address_id      && current.address_id      === current.company_address_id;
    const isBankShared    = current?.bank_details_id && current.bank_details_id === current.company_bank_details_id;

    const addressMap = {
      address_line_1: 'address_line_1', address_line_2: 'address_line_2',
      building_no: 'address_line_1', area_street_name: 'address_line_2',
      branch_address_line_1: 'address_line_1', branch_address_line_2: 'address_line_2',
      city: 'city', district: 'district', state: 'state', pincode: 'pincode',
      branch_city: 'city', branch_district: 'district', branch_state: 'state', branch_pincode: 'pincode',
    };
    const bankKeys   = ['bank_name','bank_branch','holder_name','account_number','account_type','ifsc_code'];
    const branchKeys = ['branch_name','branch_manager','branch_manager_or_admin','branch_mobile_no','branch_mail_id','branch_image'];

    const addrFields = {}, bankFields = {}, branchFields = {};
    for (const [k, v] of Object.entries(fields)) {
      if (addressMap[k])               addrFields[addressMap[k]] = v;
      else if (bankKeys.includes(k))   bankFields[k] = v;
      else if (branchKeys.includes(k)) branchFields[k === 'branch_manager_or_admin' ? 'branch_manager' : k] = v;
    }

    if (use_same_address_as_company  !== undefined) branchFields.same_as_address      = use_same_address_as_company  ?? false;
    if (use_same_bank_as_company     !== undefined) branchFields.same_as_bank_details = use_same_bank_as_company     ?? false;

    // "Clear" (only sent when "same as company" is off) nulls the branch's FK and
    // deletes its own row — after the tbl_branch UPDATE below, since tbl_branch
    // references it.
    let addressRowToDelete = null, bankRowToDelete = null;

    let address_id = current?.address_id ?? null;
    if (clearAddress) {
      branchFields.address_id = null;
      addressRowToDelete = address_id;
    } else if (use_same_address_as_company) {
      // Point branch to company's address row
      if (current?.company_address_id) { address_id = current.company_address_id; branchFields.address_id = address_id; }
    } else if (Object.keys(addrFields).length > 0) {
      if (address_id && !isAddressShared) {
        // Branch owns its own address row — safe to update in place
        const keys = Object.keys(addrFields), vals = Object.values(addrFields);
        await client.query(
          `UPDATE tbl_address SET ${keys.map((k,i)=>`${k}=$${i+1}`).join(',')}, updated_at=now() WHERE id=$${keys.length+1}`,
          [...vals, address_id]
        );
      } else {
        // No address yet, OR currently sharing company's row — always INSERT a new row for the branch
        const r = await client.query(
          `INSERT INTO tbl_address (zodu_id,address_line_1,address_line_2,city,district,state,pincode)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [zodu_id, addrFields.address_line_1??null, addrFields.address_line_2??null,
           addrFields.city??null, addrFields.district??null, addrFields.state??null, addrFields.pincode??null]
        );
        address_id = r.rows[0].id; branchFields.address_id = address_id;
      }
    }

    let bank_details_id = current?.bank_details_id ?? null;
    if (clearBank) {
      branchFields.bank_details_id = null;
      bankRowToDelete = bank_details_id;
    } else if (use_same_bank_as_company) {
      // Point branch to company's bank row
      if (current?.company_bank_details_id) { bank_details_id = current.company_bank_details_id; branchFields.bank_details_id = bank_details_id; }
    } else if (Object.keys(bankFields).length > 0) {
      if (bank_details_id && !isBankShared) {
        // Branch owns its own bank row — safe to update in place. Runs even when
        // account_number is empty so the user can clear the bank details; empty
        // strings are stored as NULL.
        const keys = Object.keys(bankFields), vals = Object.values(bankFields).map(v => (v === '' ? null : v));
        await client.query(
          `UPDATE tbl_bank_details SET ${keys.map((k,i)=>`${k}=$${i+1}`).join(',')}, updated_at=now() WHERE id=$${keys.length+1}`,
          [...vals, bank_details_id]
        );
      } else if (Object.values(bankFields).some(Boolean)) {
        // No bank yet, OR currently sharing company's row — INSERT a new row for the
        // branch (skipped when every field is blank, so no empty rows are created).
        // Empty strings are stored as NULL, same as the update path above.
        const r = await client.query(
          `INSERT INTO tbl_bank_details (zodu_id,bank_name,bank_branch,holder_name,account_number,account_type,ifsc_code)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [zodu_id, bankFields.bank_name||null, bankFields.bank_branch||null,
           bankFields.holder_name||null, bankFields.account_number||null,
           bankFields.account_type||null, bankFields.ifsc_code||null]
        );
        bank_details_id = r.rows[0].id; branchFields.bank_details_id = bank_details_id;
      }
    }

    let updated;
    if (Object.keys(branchFields).length > 0) {
      const keys = Object.keys(branchFields), vals = Object.values(branchFields);
      const r = await client.query(
        `UPDATE tbl_branch SET ${keys.map((k,i)=>`${k}=$${i+1}`).join(',')}, updated_at=now()
         WHERE zodu_id=$${keys.length+1} AND branch_id=$${keys.length+2} RETURNING *`,
        [...vals, zodu_id, branch_id]
      );
      updated = r.rows[0] || null;
    } else {
      const r = await client.query(
        `SELECT * FROM tbl_branch WHERE zodu_id=$1 AND branch_id=$2`, [zodu_id, branch_id]
      );
      updated = r.rows[0] || null;
    }

    // Safe now that tbl_branch no longer references these rows.
    await Promise.all([
      addressRowToDelete && client.query(`DELETE FROM tbl_address WHERE id=$1`, [addressRowToDelete]),
      bankRowToDelete    && client.query(`DELETE FROM tbl_bank_details WHERE id=$1`, [bankRowToDelete]),
    ]);

    await client.query('COMMIT');
    return updated;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

exports.findMaxBranchId = async (zodu_id) => {
  const r = await conn.query('SELECT max(branch_id) FROM tbl_branch WHERE zodu_id=$1', [zodu_id]);
  return r.rows[0];
};

// ── INVOICE SETTINGS ─────────────────────────────────────────────────────────

// tbl_pos_settings columns the frontend saves through the invoice-settings
// endpoint (same "Additional Settings" section) — see upsertInvoiceSettings.
const POS_FIELDS_SAVED_VIA_INVOICE_SETTINGS = ['pos_screen_type', 'kot_print_enabled'];

exports.getInvoiceSettings = async (zodu_id, branch_id, document_type = 'invoice') => {
  const r = await conn.query(
    `SELECT * FROM tbl_invoice_settings WHERE zodu_id=$1 AND branch_id=$2 AND document_type=$3`,
    [zodu_id, branch_id, document_type]
  );
  return r.rows[0] || null;
};

// Every document-type row of a branch (Retail: up to 3, others: 1).
exports.getAllInvoiceSettings = async (zodu_id, branch_id) => {
  const r = await conn.query(
    `SELECT * FROM tbl_invoice_settings WHERE zodu_id=$1 AND branch_id=$2 ORDER BY id`,
    [zodu_id, branch_id]
  );
  return r.rows;
};

// Row for a Retail branch that predates per-document-type settings has no
// quotation/proforma row yet — create it from column defaults on first access.
// ON CONFLICT DO NOTHING makes concurrent first-opens safe; the fallback SELECT
// covers the request that lost the race.
exports.ensureInvoiceSettings = async (zodu_id, branch_id, document_type) => {
  const r = await conn.query(
    `INSERT INTO tbl_invoice_settings (zodu_id, branch_id, document_type)
     SELECT zodu_id, branch_id, $3::varchar FROM tbl_branch WHERE zodu_id = $1 AND branch_id = $2
     ON CONFLICT (zodu_id, branch_id, document_type) DO NOTHING
     RETURNING *`,
    [zodu_id, branch_id, document_type]
  );
  return r.rows[0] || exports.getInvoiceSettings(zodu_id, branch_id, document_type);
};

exports.isRetailCompany = async (zodu_id) => {
  const r = await conn.query(
    `SELECT 1 FROM tbl_business WHERE zodu_id=$1 AND lower(type)='retail'`,
    [zodu_id]
  );
  return r.rowCount > 0;
};

// fileIds: the *_file_id columns. Set only by the image upload/delete flows,
// never from a request body (they are not in `allowed`).
const INVOICE_FILE_ID_COLUMNS = ['signature_file_id', 'watermark_file_id', 'receiver_signature_file_id'];

exports.upsertInvoiceSettings = async (zodu_id, branch_id, fields, document_type = 'invoice', fileIds = {}) => {
  const allowed = [
    // Invoice numbering
    'invoice_prefix', 'invoice_prefix_enabled', 'invoice_start_number',
    // Tax / payment
    'default_tax_label', 'invoice_due_days', 'default_payment_method',
    'payment_types', 'invoice_copy_types',
    // Print layout
    'invoice_template',
    'printer_inch', 'invoice_theme_color', 'show_company_logo', 'print_thank_you_message',
    'show_item_id', 'show_description', 'show_customer_details',
    'show_tax_details', 'show_payment_details', 'show_bank_details',
    'show_signature', 'show_shipping_address', 'show_serial_no',
    // Free-text blocks
    'show_terms_conditions', 'terms_conditions', 'show_notes', 'notes',
    // Quotation / proforma terms — printed instead of the general terms when on
    'show_quotation_terms', 'quotation_terms', 'show_proforma_terms', 'proforma_terms',
    // Signature image (uploaded to MinIO, see POST .../signature)
    'signature_url',
    // Watermark + receiver signature (POST .../watermark, .../receiver-signature)
    'show_watermark', 'watermark_url',
    'show_receiver_signature', 'receiver_signature_url',
    // POS settings — Additional Settings
    'stock_check_enabled', 'customer_mandatory',
  ];
  fields = { ...fields };
  for (const k of INVOICE_FILE_ID_COLUMNS) {
    if (Object.hasOwn(fileIds, k)) fields[k] = fileIds[k];
    else delete fields[k];
  }
  const cols = Object.keys(fields).filter((k) => allowed.includes(k) || INVOICE_FILE_ID_COLUMNS.includes(k));

  // pos_screen_type and kot_print_enabled live on tbl_pos_settings, not
  // tbl_invoice_settings, but the frontend saves them from this same
  // "Additional Settings" section through this endpoint — forward them to
  // tbl_pos_settings instead of dropping them or writing to the wrong table.
  const forwarded = {};
  for (const key of POS_FIELDS_SAVED_VIA_INVOICE_SETTINGS) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) forwarded[key] = fields[key];
  }
  const posRow = Object.keys(forwarded).length > 0
    ? await exports.upsertPosSettings(zodu_id, branch_id, forwarded)
    : null;

  // Mirror what GET returns (see GetInvoiceSettings) so a PUT response carries
  // the forwarded fields too, instead of silently omitting what was just saved.
  const withForwarded = (row) => {
    if (!row || !posRow) return row;
    for (const key of Object.keys(forwarded)) row[key] = posRow[key];
    return row;
  };

  if (cols.length === 0) {
    return withForwarded(await exports.getInvoiceSettings(zodu_id, branch_id, document_type));
  }

  const insertCols = ['zodu_id', 'branch_id', 'document_type', ...cols];
  const insertVals = [zodu_id, branch_id, document_type, ...cols.map((c) => fields[c])];
  const placeholders = insertVals.map((_, i) => `$${i + 1}`).join(', ');
  const updateSet = cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ');

  const r = await conn.query(
    `INSERT INTO tbl_invoice_settings (${insertCols.join(', ')})
     VALUES (${placeholders})
     ON CONFLICT (zodu_id, branch_id, document_type) DO UPDATE SET ${updateSet}
     RETURNING *`,
    insertVals
  );
  return withForwarded(r.rows[0]);
};

// ── POS SETTINGS ─────────────────────────────────────────────────────────────

exports.getPosSettings = async (zodu_id, branch_id) => {
  const r = await conn.query(
    `SELECT * FROM tbl_pos_settings WHERE zodu_id=$1 AND branch_id=$2`,
    [zodu_id, branch_id]
  );
  return r.rows[0] || null;
};

exports.upsertPosSettings = async (zodu_id, branch_id, fields) => {
  const allowed = [
    'pos_types', 'default_pos_type', 'invoice_suffix', 'invoice_suffix_enabled',
    'quotation_prefix', 'proforma_prefix',
    'quotation_prefix_enabled', 'proforma_prefix_enabled',
    'quotation_suffix', 'quotation_suffix_enabled',
    'proforma_suffix', 'proforma_suffix_enabled',
    'purchase_order_enabled', 'hold_enabled', 'pos_screen_type', 'kot_print_enabled',
    'show_item_image', 'item_description_enabled', 'vehicle_no_enabled',
  ];
  const cols = Object.keys(fields).filter((k) => allowed.includes(k));

  if (cols.length === 0) {
    return exports.getPosSettings(zodu_id, branch_id);
  }

  const insertCols = ['zodu_id', 'branch_id', ...cols];
  const insertVals = [zodu_id, branch_id, ...cols.map((c) => fields[c])];
  const placeholders = insertVals.map((_, i) => `$${i + 1}`).join(', ');
  const updateSet = cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ');

  const r = await conn.query(
    `INSERT INTO tbl_pos_settings (${insertCols.join(', ')})
     VALUES (${placeholders})
     ON CONFLICT (zodu_id, branch_id) DO UPDATE SET ${updateSet}
     RETURNING *`,
    insertVals
  );
  return r.rows[0];
};

// ── BRANCH PURGE ─────────────────────────────────────────────────────────────
// Hard-deletes this database's own branch-scoped rows: tbl_pos_settings,
// tbl_invoice_settings, tbl_roles, then tbl_branch itself. Scope intentionally
// excludes tbl_access_control/tbl_user_roles per product decision — see
// auth-service/migrations/branch_purge_function.sql.
//
// Called LAST in the delete-branch flow (branchDeleteService.js), after every
// other service has already purged its own data for this branch — tbl_branch
// is the source of truth other services validate against, so it only
// disappears once everything referencing it elsewhere is confirmed gone.
exports.purgeBranch = async (zodu_id, branch_id) => {
  const { rows } = await conn.query(
    `SELECT * FROM fn_purge_branch($1, $2)`,
    [zodu_id, branch_id]
  );
  return rows;
};

// ── COMPANY PURGE ────────────────────────────────────────────────────────────
// Hard-deletes this database's own company-scoped rows across ALL branches:
// tbl_access_control, tbl_user_roles, tbl_roles, tbl_pos_settings,
// tbl_invoice_settings, tbl_branch, tbl_user_companies (+ any now-orphaned
// tbl_users), tbl_bank_details, tbl_address, then tbl_business itself. See
// auth-service/migrations/company_purge_function.sql.
//
// Called LAST in the delete-company flow (auth-service.js's DeleteCompany),
// after every other service has already purged its own data for this
// company — tbl_business is the source of truth other services validate
// against, so it only disappears once everything referencing it elsewhere
// is confirmed gone.
exports.purgeCompany = async (zodu_id) => {
  const { rows } = await conn.query(
    `SELECT * FROM fn_purge_company($1)`,
    [zodu_id]
  );
  return rows;
};

// ── ADMIN CONSOLE ────────────────────────────────────────────────────────────
// Cross-tenant reads for zodu_admin_panel — never called by the product
// frontend/gateway, only by admin-service's internal-key-protected calls
// (see /internal/admin/* in internal-controller.js).

exports.listCompaniesPaged = async ({ page = 1, limit = 20, search = '' }) => {
  const offset = (Number(page) - 1) * Number(limit);
  const params = [];
  let where = '';
  if (search) {
    params.push(`%${search}%`);
    where = `WHERE b.business_name ILIKE $${params.length} OR b.mail_id ILIKE $${params.length}`;
  }

  const countParams = [...params];
  const { rows: countRows } = await conn.query(
    `SELECT COUNT(*)::int AS total FROM tbl_business b ${where}`,
    countParams
  );

  params.push(Number(limit), offset);
  const { rows } = await conn.query(
    `SELECT b.zodu_id, b.business_name, b.owner_admin_name, b.mobile_no,
            b.mail_id, b.gst_no, b.type, b.status, b.created_at
     FROM tbl_business b
     ${where}
     ORDER BY b.created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  return { rows, total: countRows[0].total };
};

exports.listSubscriptionsPaged = async ({ page = 1, limit = 20, status = '' }) => {
  const offset = (Number(page) - 1) * Number(limit);
  const params = [];
  let where = '';
  if (status) {
    params.push(status);
    where = `WHERE CASE
                WHEN s.status = 'trial'  AND s.trial_end_date        < now() THEN 'trial_expired'
                WHEN s.status = 'active' AND s.subscription_end_date < now() THEN 'subscription_expired'
                ELSE s.status
              END = $${params.length}`;
  }

  const countParams = [...params];
  const { rows: countRows } = await conn.query(
    `SELECT COUNT(*)::int AS total FROM tbl_subscription s ${where}`,
    countParams
  );

  params.push(Number(limit), offset);
  const { rows } = await conn.query(
    `SELECT s.zodu_id, s.branch_id, b.business_name, b.mail_id, br.branch_mobile_no as mobile_no, br.branch_mail_id as branch_mail_id,
            s.plan_code,
            TO_CHAR(s.trial_start_date,  'DD Mon YYYY') AS trial_start_date,
            TO_CHAR(s.trial_end_date,  'DD Mon YYYY') AS trial_end_date,
            TO_CHAR(s.subscription_start_date, 'DD Mon YYYY') AS subscription_start_date,
            TO_CHAR(s.subscription_end_date, 'DD Mon YYYY') AS subscription_end_date,
            s.created_at,
            TO_CHAR(b.created_at,  'DD Mon YYYY') AS company_created_at,
            br.branch_name,
            TO_CHAR(br.created_at, 'DD Mon YYYY') AS branch_created_at,
            CASE
              WHEN s.status = 'trial'  AND s.trial_end_date        < now() THEN 'trial_expired'
              WHEN s.status = 'active' AND s.subscription_end_date < now() THEN 'subscription_expired'
              ELSE s.status
            END AS effective_status
     FROM tbl_subscription s
     JOIN tbl_business b ON b.zodu_id = s.zodu_id
     LEFT JOIN tbl_branch br ON br.zodu_id = s.zodu_id AND br.branch_id = s.branch_id
     ${where}
     ORDER BY COALESCE(br.created_at, s.created_at) DESC, s.created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  return { rows, total: countRows[0].total };
};
