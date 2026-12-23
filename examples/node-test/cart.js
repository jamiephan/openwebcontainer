// Mounted into the container as cart.js: the code under test.
export class Cart {
  #items = new Map();

  add(name, price, qty = 1) {
    if (!(price >= 0)) throw new RangeError(`invalid price for ${name}`);
    const item = this.#items.get(name) ?? { price, qty: 0 };
    item.qty += qty;
    this.#items.set(name, item);
    return this;
  }

  remove(name) {
    this.#items.delete(name);
    return this;
  }

  get count() {
    let n = 0;
    for (const { qty } of this.#items.values()) n += qty;
    return n;
  }

  total({ discount = 0 } = {}) {
    let sum = 0;
    for (const { price, qty } of this.#items.values()) sum += price * qty;
    return Math.round(sum * (1 - discount) * 100) / 100;
  }
}
