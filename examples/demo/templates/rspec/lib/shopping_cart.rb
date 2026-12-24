class ShoppingCart
  Item = Struct.new(:name, :price, :quantity)

  class InvalidQuantity < ArgumentError; end

  attr_reader :items

  def initialize
    @items = []
  end

  def add(name, price:, quantity: 1)
    raise InvalidQuantity, 'quantity must be at least 1' if quantity < 1

    existing = items.find { |item| item.name == name }
    existing ? existing.quantity += quantity : items << Item.new(name, price, quantity)
    self
  end

  def subtotal
    items.sum { |item| item.price * item.quantity }
  end

  # 10% off from 50 upwards.
  def total
    subtotal >= 50 ? (subtotal * 0.9).round(2) : subtotal
  end

  def empty?
    items.empty?
  end
end
