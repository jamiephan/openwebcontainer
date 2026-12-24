require 'json'

puts "ruby #{JSON.parse(File.read('data.json'))['numbers'].sort}"
