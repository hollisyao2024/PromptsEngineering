'use strict';

const { replay } = require('../../agent-runner/__tests__/autonomy-replay.helpers');
const { pathsDocument, prdDocument, writeFiles } = require('./fixtures/business-testing/builders');
const { designDoc } = require('./qa-design.helpers');

const mapping = {
  pathId: 'PTH-SHOP-001', ac: 'AC-SHOP-001-01', tc: 'TC-SHOP-001', rule: 'RUL-SHOP-001',
  platform: 'web', terms: ['购物车结算', '前往收银台'], driver: 'shop.web', environment: 'isolated',
  launch: 'local checkout fixture', entry: '#checkout', readback: '#screen',
  forbidden: ['提交订单', '已扣款'], cleanup: 'close the isolated profile',
};

function shop(t, features = [mapping]) {
  const s = replay(t, 'local');
  const spec = designDoc({
    rules: [[mapping.rule, 'rule', '购物车结算进入支付页', mapping.ac, 'P0', 'example', mapping.tc]],
    advs: [], bugs: [], changes: [],
  });
  const dir = 'docs/qa-modules/shop/';
  writeFiles(s.projectRoot, {
    'docs/prd-modules/shop/PRD.md': prdDocument(), [dir + 'PATHS.md']: pathsDocument(),
    [dir + 'TEST-DESIGN.md']: spec,
    ...(features ? { [dir + 'DRIVERS.json']: JSON.stringify({ version: 1, features }) } : {}),
  });
  return s;
}
module.exports = { shop, mapping };
