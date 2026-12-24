# Net::HTTP (and RubyGems' vendored copy) to the outside world. There are no outbound sockets, so requests to other hosts go
# through the container's synchronous fetch (direct when CORS allows it, else the configured proxy).
# Requests to localhost use the virtual network like any other socket.
require 'owc/rpc'
require 'stringio'

module OWC
  module HTTP
    LOCAL = ['localhost', '127.0.0.1', '0.0.0.0', '::1'].freeze
    # fetch() owns the connection: these are refused or rewritten by it.
    DROP = %w[host connection content-length accept-encoding transfer-encoding keep-alive te upgrade expect].freeze

    # Replaces the parts of Net::HTTP (or RubyGems' vendored copy) that touch the socket.
    module Client
      private

      def owc_outbound? = !LOCAL.include?(address)

      def connect
        return super unless owc_outbound?

        @socket = OWC::HTTP::Socket.new
      end

      def transport_request(req)
        return super unless owc_outbound?

        net = self.class.name.sub(/::HTTP\z/, '')
        net = Object.const_get(net)
        scheme = use_ssl? ? 'https' : 'http'
        url = "#{scheme}://#{address}#{":#{port}" unless port == (use_ssl? ? 443 : 80)}#{req.path}"
        headers = {}
        req.each_capitalized { |k, v| headers[k] = v unless DROP.include?(k.downcase) }
        body = req.body
        body = req.body_stream.read if req.body_stream
        body = URI.encode_www_form(req.instance_variable_get(:@body_data)) if body.nil? && req.instance_variable_get(:@body_data)
        value, bin = OWC.call('fetch', { url: url, method: req.method, headers: headers }, body)

        raw = +"HTTP/1.1 #{value['status']} #{value['statusText']}\r\n".b
        value['headers'].each do |k, v|
          raw << "#{k}: #{v}\r\n".b unless %w[content-encoding content-length transfer-encoding].include?(k.downcase)
        end
        raw << "content-length: #{bin.bytesize}\r\n\r\n".b << bin
        io = net.const_get(:BufferedIO).new(StringIO.new(raw))
        res = net.const_get(:HTTPResponse).read_new(io)
        res.decode_content = false
        res.uri = req.uri
        res.reading_body(io, req.response_body_permitted?) { yield res if block_given? }
        res
      end
    end

    class Socket
      # Net::HTTP and Bundler's persistent connections configure the socket; fetch ignores it.
      attr_accessor :read_timeout, :write_timeout, :continue_timeout, :debug_output

      def initialize = @closed = false
      def closed? = @closed
      def close = @closed = true
      def io = self
      def setsockopt(*) = 0
    end
  end
end
