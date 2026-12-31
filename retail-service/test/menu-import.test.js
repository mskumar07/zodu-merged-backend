// Excel bulk upload: the sheet's columns, the company/branch check and
// all-or-nothing saving. The database and repository are mocked.
const request = require('supertest');
const XLSX = require('xlsx');
const { bearer, USERS } = require('@zodu/security/testing');

jest.mock('../src/database/connection', () => ({ query: jest.fn(async () => ({ rows: [] })), connect: jest.fn() }));
jest.mock('../src/repository/menu-repo', () => ({
  createMenuItemsBulk: jest.fn(async (client, items) => items.length),
}));

const conn = require('../src/database/connection');
const repo = require('../src/repository/menu-repo');
const app = require('../src/express-app');

let client;
let existing;
beforeEach(() => {
  jest.clearAllMocks();
  existing = [];
  client = {
    query: jest.fn(async (sql) => ({ rows: /^\s*SELECT item_id/.test(sql) ? existing : [] })),
    release: jest.fn(),
  };
  conn.connect.mockResolvedValue(client);
});

// The columns of the shop's sheet.
const row = (over = {}) => ({
  item_id: 'K06431', zodu_id: 'Z001', branch_id: 'B1', item_type: 'S', item_name: 'KIT BRAKE SHOE',
  category_id: 324, sku: '', barcode: '', hsn_code: 87141090, unit: 79, mrp: '1,300.00', sell_price: 290,
  purchase_price: 290, gst_type: 2, tax_incl_type: 'Inclusive', img_url: '', available_qty: 50, reorder_level: 5,
  ...over,
});

const sheet = (rows) => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows), 'Sheet1');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
};

const upload = (rows) => request(app).post('/api/products/upload-excel')
  .set(bearer(USERS.owner)).attach('file', sheet(rows), 'items.xlsx');

test('saves each row', async () => {
  const res = await upload([row(), row({ item_id: 'K06432' })]);

  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ success: true, inserted: 2, skipped: [] });
  expect(repo.createMenuItemsBulk.mock.calls[0][1][0]).toMatchObject({
    zodu_id: 'Z001', branch_id: 'B1', hsn_code: '87141090', mrp: 1300, tax_incl_type: true, opening_stock: 50,
  });
  expect(client.query).toHaveBeenCalledWith('COMMIT');
});

test('items the branch already has are skipped', async () => {
  existing = [{ item_id: 'K06431' }];
  const res = await upload([row(), row({ item_id: 'K06432' })]);

  expect(res.body).toMatchObject({ inserted: 1, skipped: ['K06431'] });
});

test.each([
  ['another company', { zodu_id: 'Z002' }],
  ['another branch', { branch_id: 'B2' }],
  ['no item name', { item_name: '' }],
  ['a repeated item_id', { item_id: 'K06431' }],
])('%s → 400 with the row number, nothing saved', async (_, over) => {
  const res = await upload([row(), row({ item_id: 'K06432', ...over })]);

  expect(res.status).toBe(400);
  expect(res.body.errors[0].row).toBe(3);
  expect(repo.createMenuItemsBulk).not.toHaveBeenCalled();
});

test('a failing insert rolls the whole file back', async () => {
  repo.createMenuItemsBulk.mockRejectedValueOnce(new Error('boom'));
  const res = await upload([row()]);

  expect(res.status).toBe(500);
  expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  expect(client.release).toHaveBeenCalled();
});

test('no token → 401', async () => {
  expect((await request(app).post('/api/products/upload-excel')).status).toBe(401);
});
