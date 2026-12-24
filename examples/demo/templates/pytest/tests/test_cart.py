from decimal import Decimal

import pytest

from cart import OutOfStock


def test_a_new_cart_is_empty(cart):
    assert cart.items == {}
    assert cart.total() == 0


def test_adding_twice_adds_up(cart):
    cart.add("apple", 2)
    cart.add("apple", 3)
    assert cart.items == {"apple": 5}


def test_cannot_sell_more_than_there_is(cart):
    cart.add("bread", 2)
    with pytest.raises(OutOfStock, match="bread"):
        cart.add("bread")
    assert cart.items["bread"] == 2


@pytest.mark.parametrize("quantity", [0, -1])
def test_quantity_must_be_positive(cart, quantity):
    with pytest.raises(ValueError):
        cart.add("apple", quantity)


@pytest.mark.parametrize(
    ("discount", "total"),
    [(0, "3.55"), (10, "3.20"), (50, "1.78"), (100, "0.00")],
)
def test_discount(cart, discount, total):
    cart.add("bread")
    cart.add("apple")
    assert cart.total(discount) == Decimal(total)
