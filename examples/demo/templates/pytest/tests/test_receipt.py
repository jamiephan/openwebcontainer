import sys


def test_receipt_can_be_saved(cart, tmp_path):
    cart.add("cheese")
    file = tmp_path / "receipt.txt"
    file.write_text(cart.receipt())
    assert file.read_text().splitlines()[-1].split() == ["Total", "7.95"]


def test_receipt_can_be_printed(cart, capsys):
    cart.add("apple", 4)
    print(cart.receipt(), file=sys.stdout)
    assert "4 x apple" in capsys.readouterr().out
