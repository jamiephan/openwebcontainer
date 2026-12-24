require 'shopping_cart'

RSpec.describe ShoppingCart do
  subject(:cart) { described_class.new }

  it 'starts empty' do
    expect(cart).to be_empty
    expect(cart.total).to eq(0)
  end

  describe '#add' do
    it 'merges items with the same name' do
      cart.add('Apple', price: 2).add('Apple', price: 2, quantity: 3)

      expect(cart.items.size).to eq(1)
      expect(cart.items.first.quantity).to eq(4)
    end

    it 'rejects a quantity below one' do
      expect { cart.add('Apple', price: 2, quantity: 0) }
        .to raise_error(ShoppingCart::InvalidQuantity, /at least 1/)
    end
  end

  describe '#total' do
    it 'is the subtotal for small orders' do
      cart.add('Book', price: 20, quantity: 2)

      expect(cart.total).to eq(40)
    end

    it 'takes 10% off from 50 upwards' do
      cart.add('Keyboard', price: 60)

      expect(cart.total).to eq(54.0)
    end
  end
end
