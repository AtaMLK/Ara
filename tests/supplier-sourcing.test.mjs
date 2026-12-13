import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confirmedSourcingItems, isAryaWebsite, representedAryaBrand, supplierRegion } from '../src/lib/suppliers/sourcing.ts';

test('Arya representation matches the agreed brands without treating part numbers or other companies as brands', () => {
  assert.equal(representedAryaBrand('G.M. International', 'Repeater'), 'GMI');
  assert.equal(representedAryaBrand(undefined, 'Connection Technology Center accelerometer'), 'CTC');
  assert.equal(representedAryaBrand('Hansford Sensors', 'Sensor'), 'Hansford');
  assert.equal(representedAryaBrand('Other Controls', 'Replacement for GMI'), undefined);
  assert.equal(representedAryaBrand(undefined, 'D5036D'), undefined);
  assert.equal(isAryaWebsite('https://www.aryaautomation.com/catalog/item'), true);
  assert.equal(isAryaWebsite('https://aryaautomation.com.example.org/'), false);
});

test('an exact part number and quantity belong to only their requested item', () => {
  const row = (id, type, value, source_ref) => ({ id, type, value, source_ref });
  const [repeater, sensor] = confirmedSourcingItems([
    row('product-1', 'product', 'Dual-channel repeater', 'intake:item:0'),
    row('model-1', 'model_part_number', 'D5036D', 'intake:item:0'),
    row('quantity-1', 'quantity', '18 pcs', 'intake:item:0'),
    row('product-2', 'product', 'Hansford temperature sensor', 'intake:item:1'),
    row('quantity-2', 'quantity', '50 pcs', 'intake:item:1'),
  ]);
  assert.equal(repeater.model, 'D5036D');
  assert.equal(repeater.numericQuantity, 18);
  assert.equal(sensor.model, undefined);
  assert.equal(sensor.numericQuantity, 50);
  assert.equal(sensor.aryaBrand, 'Hansford');
  assert.equal(confirmedSourcingItems([row('model-1', 'model_part_number', 'D5036D', null)])[0].model, 'D5036D');
});

test('supplier locations preserve Türkiye, Europe, other, and unconfirmed options', () => {
  assert.deepEqual(['Türkiye', 'Turkey', 'DE', 'Almanya', 'United Kingdom', 'Japan', null].map(supplierRegion),
    ['turkey', 'turkey', 'europe', 'europe', 'europe', 'other', 'unknown']);
});
