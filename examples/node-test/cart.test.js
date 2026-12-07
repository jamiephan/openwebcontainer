// Mounted into the container as cart.test.js: run with `node --test`.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Cart } from './cart.js';

describe('Cart', () => {
  let cart;
  beforeEach(() => {
    cart = new Cart().add('apple', 0.5, 4).add('bread', 2.25);
  });

  it('counts items', () => {
    assert.equal(cart.count, 5);
  });

  it('adds up the total', () => {
    assert.equal(cart.total(), 4.25);
  });

  it('applies a discount', () => {
    assert.equal(cart.total({ discount: 0.2 }), 3.4);
  });

  it('merges repeated items', () => {
    cart.add('apple', 0.5);
    assert.equal(cart.count, 6);
  });

  it('removes items', () => {
    assert.equal(cart.remove('bread').total(), 2);
  });

  it('rejects invalid prices', () => {
    assert.throws(() => cart.add('ghost', NaN), RangeError);
  });

  it.todo('supports coupons');
});
