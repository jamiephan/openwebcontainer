# The WASI build has OpenSSL's cryptography but no TLS (there are no sockets to run it on). HTTPS
# requests go through the container's fetch, so libraries only need these names to be present.
require File.join(RbConfig::CONFIG['rubylibdir'], 'openssl.rb')

unless defined?(OpenSSL::SSL)
  module OpenSSL
    module SSL
      class SSLError < OpenSSL::OpenSSLError; end

      VERIFY_NONE = 0
      VERIFY_PEER = 1
      VERIFY_FAIL_IF_NO_PEER_CERT = 2
      OP_ALL = 0

      class SSLContext
        def initialize(*) = raise(NotImplementedError, 'TLS sockets are not available in OpenWebContainer; use Net::HTTP for HTTPS')
      end

      class SSLSocket
        def initialize(*) = raise(NotImplementedError, 'TLS sockets are not available in OpenWebContainer; use Net::HTTP for HTTPS')
      end
    end
  end
end
