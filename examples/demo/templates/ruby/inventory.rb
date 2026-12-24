Item = Struct.new(:name, :price, :quantity, keyword_init: true) do
  def total = price * quantity
end

class Inventory
  include Enumerable

  def initialize
    @items = []
  end

  def add(name, price:, quantity:)
    @items << Item.new(name: name, price: price, quantity: quantity)
    self
  end

  def each(&) = @items.each(&)

  def to_csv
    map { |item| "#{item.name},#{item.price},#{item.quantity}\n" }.join
  end
end
