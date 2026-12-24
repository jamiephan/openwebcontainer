"""A shopping cart. Break something and run `pytest` again."""

from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal


class OutOfStock(Exception):
    pass


@dataclass
class Cart:
    stock: dict[str, int]
    prices: dict[str, Decimal]
    items: dict[str, int] = field(default_factory=dict)

    def add(self, name, quantity=1):
        if quantity < 1:
            raise ValueError("quantity must be positive")
        wanted = self.items.get(name, 0) + quantity
        if wanted > self.stock.get(name, 0):
            raise OutOfStock(name)
        self.items[name] = wanted

    @property
    def subtotal(self):
        return sum((self.prices[name] * quantity for name, quantity in self.items.items()), Decimal())

    def total(self, discount=0):
        """The price after a discount in percent, rounded to cents."""
        if not 0 <= discount <= 100:
            raise ValueError("discount must be between 0 and 100")
        total = self.subtotal * (100 - discount) / 100
        return total.quantize(Decimal("0.01"), ROUND_HALF_UP)

    def receipt(self):
        lines = [f"{quantity} x {name:<10} {self.prices[name] * quantity:>8}" for name, quantity in self.items.items()]
        return "\n".join([*lines, f"{'Total':<14} {self.total():>8}"])
