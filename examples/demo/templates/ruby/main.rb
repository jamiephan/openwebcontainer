# Plain Ruby on CRuby 4.0 (WebAssembly). Edit this file, then run `ruby main.rb`.
require_relative 'inventory'

inventory = Inventory.new
inventory.add('Ruby', price: 12.5, quantity: 4)
inventory.add('Sapphire', price: 9.75, quantity: 2)
inventory.add('Emerald', price: 15.0, quantity: 1)

puts "Hello from Ruby #{RUBY_VERSION} on #{RUBY_PLATFORM}"
puts

inventory.sort_by { |item| -item.total }.each do |item|
  puts format('%-10<name>s %<quantity>2d x %<price>6.2f = %<total>7.2f', **item.to_h, total: item.total)
end

puts
puts "Total value: #{format('%.2f', inventory.sum(&:total))}"

File.write('inventory.csv', inventory.to_csv)
puts 'Saved inventory.csv'
