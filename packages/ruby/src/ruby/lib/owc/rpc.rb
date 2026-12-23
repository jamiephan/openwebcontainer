# Talks to the launcher (JavaScript) through a private file: its WASI wrapper turns a write to
# /dev/owc/rpc into a request and the following reads into the response.
require 'json'

module OWC
  class Error < StandardError; end

  def self.call(op, args = {}, body = nil)
    head = JSON.generate(args.merge(op: op)).b
    body = body.to_s.b
    File.open('/dev/owc/rpc', 'r+b') do |f|
      f.sync = true
      f.write([head.bytesize, body.bytesize].pack('NN') + head + body)
      head_len, body_len = f.read(8).unpack('NN')
      res = JSON.parse(f.read(head_len).force_encoding('UTF-8'))
      bin = body_len.zero? ? ''.b : f.read(body_len)
      raise_error(res['error'], res['message']) if res['error']
      [res['value'], bin]
    end
  end

  def self.raise_error(code, message)
    klass = Errno.const_get(code) if code.to_s.match?(/\AE[A-Z0-9]+\z/) && Errno.const_defined?(code)
    raise klass, message if klass

    raise Error, message
  end

  # An IO object for a descriptor the launcher provides (socket, listener or pipe end).
  def self.open_fd(path, mode = 'r+b')
    IO.sysopen(path, mode)
  end
end
