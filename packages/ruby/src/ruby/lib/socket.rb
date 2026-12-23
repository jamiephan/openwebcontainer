# `require 'socket'` for OpenWebContainer. WASI preview1 Ruby has no socket extension; these classes
# are real IO objects over the container's virtual network, so read/gets/write/IO.select work.
# Only TCP between processes of the container is possible (plus HTTP(S) outwards via Net::HTTP).
require 'owc/rpc'

class SocketError < StandardError; end

class BasicSocket < IO
  class << self
    attr_accessor :do_not_reverse_lookup
  end
  self.do_not_reverse_lookup = true

  attr_accessor :do_not_reverse_lookup

  # Sockets by descriptor, for for_fd (WEBrick rewraps the servers Socket.tcp_server_sockets made).
  BY_FD = {}

  def self.for_fd(fd)
    source = BY_FD.fetch(fd) { raise Errno::EBADF, "not a socket: #{fd}" }
    socket = allocate
    IO.instance_method(:initialize).bind_call(socket, fd, 'r+b')
    source.instance_variables.each { |name| socket.instance_variable_set(name, source.instance_variable_get(name)) }
    socket
  end

  def setsockopt(*) = 0
  def getsockopt(level, name) = Socket::Option.new(level, name)
  def shutdown(how = Socket::SHUT_RDWR)
    OWC.call('shutdown', id: @owc_id) if how != Socket::SHUT_RD && how != :SHUT_RD && how != :RD
    0
  end

  def close_write
    return close if closed_read?

    shutdown(Socket::SHUT_WR)
    @write_closed = true
    nil
  end

  def close_read
    return close if @write_closed

    @read_closed = true
    nil
  end

  def send(data, _flags, *) = syswrite(data)

  def recv(length, _flags = 0, outbuf = nil)
    data = readpartial(length, *[outbuf].compact)
    data
  rescue EOFError
    outbuf ? outbuf.clear : ''.b
  end

  def recv_nonblock(length, _flags = 0, outbuf = nil, exception: true)
    read_nonblock(length, *[outbuf].compact, exception: exception)
  end

  def sendmsg(data, *) = send(data, 0)
  def recvmsg(length = 65536, *) = [recv(length), nil, 0]

  def local_address = Addrinfo.tcp('127.0.0.1', @local_port.to_i)
  def remote_address = Addrinfo.tcp('127.0.0.1', @remote_port.to_i)

  private

  def closed_read? = @read_closed
end

class IPSocket < BasicSocket
  def addr(*) = ['AF_INET', @local_port.to_i, 'localhost', '127.0.0.1']
  def peeraddr(*) = ['AF_INET', @remote_port.to_i, 'localhost', '127.0.0.1']

  def self.getaddress(host)
    return host if host.match?(/\A[\d.]+\z/) || host.include?(':')
    return '127.0.0.1' if host == 'localhost'

    raise SocketError, "getaddrinfo: Name or service not known (#{host})"
  end
end

class TCPSocket < IPSocket
  LOCAL = ['localhost', '127.0.0.1', '0.0.0.0', '::1', '::', nil, ''].freeze

  def self.open(*args, **opts)
    sock = new(*args, **opts)
    return sock unless block_given?

    begin
      yield sock
    ensure
      sock.close unless sock.closed?
    end
  end

  def self.gethostbyname(host) = [host, [], 2, IPSocket.getaddress(host)]

  def initialize(host, port, *_local, accepted: nil, **)
    if accepted
      @owc_id = accepted['id']
      @remote_port = accepted['remotePort']
      @local_port = accepted['port']
    else
      port = Socket.port_number(port)
      unless LOCAL.include?(host)
        raise SocketError, "cannot open a TCP connection to #{host}: OpenWebContainer only has TCP inside the container (use Net::HTTP for outbound HTTP)"
      end

      @remote_port = port
      @owc_id = OWC.call('connect', port: port).first['id']
    end
    super(OWC.open_fd("/dev/owc/sock/#{@owc_id}"), 'r+b')
    self.sync = true
    BasicSocket::BY_FD[fileno] = self
  end
end

class TCPServer < TCPSocket
  def self.open(*args)
    server = new(*args)
    return server unless block_given?

    begin
      yield server
    ensure
      server.close unless server.closed?
    end
  end

  def initialize(host = nil, port)
    @local_port = OWC.call('listen', port: Socket.port_number(port)).first['port']
    IO.instance_method(:initialize).bind_call(self, OWC.open_fd("/dev/owc/port/#{@local_port}"), 'r+b')
    BasicSocket::BY_FD[fileno] = self
  end

  def accept
    loop do
      sock = take(-1)
      return sock if sock
    end
  end

  def accept_nonblock(exception: true)
    sock = take(0)
    return sock if sock
    return :wait_readable unless exception

    raise IO::EAGAINWaitReadable
  end

  def sysaccept = accept.fileno
  def listen(_backlog) = 0

  private

  def take(timeout)
    raise IOError, 'closed stream' if closed?

    conn = OWC.call('accept', port: @local_port, timeout: timeout).first
    conn && TCPSocket.new(nil, nil, accepted: conn.merge('port' => @local_port))
  end
end

class UDPSocket < IPSocket
  def initialize(*) = raise(NotImplementedError, 'UDP is not available in OpenWebContainer')
end

class Addrinfo
  attr_reader :ip_address, :ip_port

  def initialize(host, port)
    @ip_address = host
    @ip_port = port
  end

  def self.tcp(host, port) = new(host == 'localhost' ? '127.0.0.1' : host.to_s, Socket.port_number(port))
  def self.ip(host) = tcp(host, 0)
  def self.getaddrinfo(host, port, *) = [tcp(IPSocket.getaddress(host || '127.0.0.1'), port || 0)]
  def self.foreach(host, port, *, &block) = getaddrinfo(host, port).each(&block)

  def afamily = ipv6? ? Socket::AF_INET6 : Socket::AF_INET
  def pfamily = afamily
  def protocol = Socket::IPPROTO_TCP
  def socktype = Socket::SOCK_STREAM
  def ip? = true
  def unix? = false
  def ipv4? = !ipv6?
  def ipv6? = ip_address.include?(':')
  def ipv4_loopback? = ip_address.start_with?('127.')
  def ipv6_loopback? = ip_address == '::1'
  def ipv4_private? = false
  def ipv6_linklocal? = false
  def ipv4_multicast? = false
  def ipv6_multicast? = false
  def connect(*) = TCPSocket.new(ip_address, ip_port)
  def inspect = "#<Addrinfo: #{ip_address}:#{ip_port} TCP>"
  def inspect_sockaddr = "#{ip_address}:#{ip_port}"
end

class Socket < BasicSocket
  class Option
    attr_reader :level, :optname

    def initialize(level, optname)
      @level = level
      @optname = optname
    end

    def int = 0
    def bool = false
    def unpack(*) = [0]
  end

  module Constants
    AF_UNSPEC = PF_UNSPEC = 0
    AF_UNIX = PF_UNIX = AF_LOCAL = PF_LOCAL = 1
    AF_INET = PF_INET = 2
    AF_INET6 = PF_INET6 = 10
    SOCK_STREAM = 1
    SOCK_DGRAM = 2
    IPPROTO_IP = 0
    IPPROTO_TCP = 6
    IPPROTO_UDP = 17
    IPPROTO_IPV6 = 41
    SOL_SOCKET = 1
    SO_REUSEADDR = 2
    SO_REUSEPORT = 15
    SO_KEEPALIVE = 9
    SO_LINGER = 13
    SO_ERROR = 4
    SO_SNDBUF = 7
    SO_RCVBUF = 8
    SO_BROADCAST = 6
    TCP_NODELAY = 1
    TCP_CORK = 3
    TCP_DEFER_ACCEPT = 9
    IPV6_V6ONLY = 26
    SHUT_RD = 0
    SHUT_WR = 1
    SHUT_RDWR = 2
    MSG_OOB = 1
    MSG_PEEK = 2
    MSG_DONTWAIT = 64
    SOMAXCONN = 4096
    INADDR_ANY = 0
    NI_NUMERICHOST = 1
    NI_NUMERICSERV = 2
    AI_PASSIVE = 1
  end
  include Constants

  def initialize(*)
    raise NotImplementedError, 'raw Socket objects are not available in OpenWebContainer; use TCPServer, TCPSocket or Socket.tcp'
  end

  def self.port_number(port)
    return 0 if port.nil? || port == ''
    return port if port.is_a?(Integer)
    return Integer(port, 10) if port.to_s.match?(/\A\d+\z/)

    { 'http' => 80, 'https' => 443 }.fetch(port.to_s) { raise SocketError, "unknown service #{port}" }
  end

  def self.tcp(host, port, *_local, **, &block) = TCPSocket.open(host, port, &block)
  def self.tcp_server_sockets(host, port = nil)
    host, port = nil, host if port.nil?
    servers = [TCPServer.new(host, port)]
    return servers unless block_given?

    begin
      yield servers
    ensure
      servers.each { |s| s.close unless s.closed? }
    end
  end

  def self.accept_loop(*servers)
    servers.flatten!
    loop do
      IO.select(servers)[0].each { |s| yield s.accept, s.local_address }
    end
  end

  def self.tcp_server_loop(host, port = nil, &block)
    tcp_server_sockets(host, port) { |servers| accept_loop(servers, &block) }
  end

  def self.getaddrinfo(host, port, *)
    ip = IPSocket.getaddress(host || '127.0.0.1')
    [['AF_INET', port_number(port), host || ip, ip, AF_INET, SOCK_STREAM, IPPROTO_TCP]]
  end

  def self.gethostname = 'localhost'
  def self.ip_address_list = [Addrinfo.tcp('127.0.0.1', 0)]
  def self.getifaddrs = []
  def self.sockaddr_in(port, host) = "#{host}:#{port}"
  def self.unpack_sockaddr_in(addr) = addr.split(':').then { |h, p| [p.to_i, h] }
  class << self
    alias pack_sockaddr_in sockaddr_in
  end
end
