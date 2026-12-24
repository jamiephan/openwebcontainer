<?php

namespace App;

use InvalidArgumentException;

/** A shopping cart. Prices are in cents, so that sums stay exact. */
class Cart implements \Countable
{
    /** @var array<string, array{price: int, quantity: int}> */
    private array $items = [];

    public function add(string $name, int $price, int $quantity = 1): void
    {
        if ($price < 0 || $quantity < 1) {
            throw new InvalidArgumentException('The price cannot be negative and the quantity must be at least 1.');
        }

        $this->items[$name] = [
            'price' => $price,
            'quantity' => ($this->items[$name]['quantity'] ?? 0) + $quantity,
        ];
    }

    public function remove(string $name): void
    {
        unset($this->items[$name]);
    }

    public function count(): int
    {
        return array_sum(array_column($this->items, 'quantity'));
    }

    public function total(int $discountPercent = 0): int
    {
        $sum = array_sum(array_map(fn (array $item) => $item['price'] * $item['quantity'], $this->items));

        return (int) round($sum * (100 - $discountPercent) / 100);
    }
}
