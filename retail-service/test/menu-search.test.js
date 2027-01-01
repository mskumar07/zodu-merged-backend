// Menu item search order (src/repository/menu-repo.js getMenuItems).
const { getMenuItems } = require('../src/repository/menu-repo');

function fakeClient() {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: /COUNT\(\*\)/.test(sql) ? [{ count: '0' }] : [] };
    },
  };
}

const at = { zodu_id: 'Z001', branch_id: 'B1', page: 2, limit: 20 };

test('a search puts the exact item code or barcode before partial matches', async () => {
  const c = fakeClient();
  await getMenuItems(c, { ...at, search: 'K10', category_ids: [3] });
  const [count, page] = c.calls;
  expect(count.params).toEqual(['Z001', 'B1', '%K10%', [3]]);
  expect(page.params).toEqual(['Z001', 'B1', '%K10%', [3], 20, 20, 'K10']);
  expect(page.sql).toMatch(/ORDER BY CASE WHEN LOWER\(TRIM\(m\.item_id::text\)\) = LOWER\(\$7::text\)/);
  expect(page.sql).toMatch(/LIMIT \$5 OFFSET \$6/);
});

test('without a search the list stays in item code order', async () => {
  const c = fakeClient();
  await getMenuItems(c, { ...at, search: null });
  expect(c.calls[1].sql).toMatch(/ORDER BY m\.item_id ASC/);
  expect(c.calls[1].params).toEqual(['Z001', 'B1', 20, 20]);
});
