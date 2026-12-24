from decimal import Decimal

import pytest

from cart import Cart


@pytest.fixture
def cart():
    return Cart(
        stock={"apple": 10, "bread": 2, "cheese": 1},
        prices={"apple": Decimal("0.35"), "bread": Decimal("3.20"), "cheese": Decimal("7.95")},
    )
