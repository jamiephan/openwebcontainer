# Adapts libraries as they are loaded: Ruby's WASI build has no threads and no outbound sockets.
require 'owc/process'
require 'owc/net_http'

module OWC
  # Open3's capture methods on child_process.spawnSync. Its pipe-based methods need a child that
  # runs concurrently with the caller, which is not possible here.
  module Open3Sync
    def capture3(*cmd, stdin_data: '', binmode: false, **opts)
      status, out, err = OWC.spawn(cmd, input: stdin_data, out: :capture, err: :capture, **opts)
      [OWC.text(out, binmode), OWC.text(err, binmode), status]
    end

    def capture2(*cmd, stdin_data: '', binmode: false, **opts)
      status, out, = OWC.spawn(cmd, input: stdin_data, out: :capture, **opts)
      [OWC.text(out, binmode), status]
    end

    def capture2e(*cmd, stdin_data: '', binmode: false, **opts)
      env = cmd.first.is_a?(Hash) ? cmd.shift : {}
      line = cmd.size == 1 ? "{ #{cmd[0]}\n} 2>&1" : "#{cmd.map { |c| OWC.quote(c) }.join(' ')} 2>&1"
      status, out, = OWC.spawn([env, '/bin/sh', '-c', line], input: stdin_data, out: :capture, **opts)
      [OWC.text(out, binmode), status]
    end

    %i[popen2 popen2e popen3 pipeline pipeline_r pipeline_w pipeline_rw pipeline_start].each do |name|
      define_method(name) do |*, **|
        raise NotImplementedError, "Open3.#{name} needs concurrent processes, which OpenWebContainer's Ruby cannot do; use Open3.capture3"
      end
    end
  end

  # WEBrick serves each connection on a new thread; here it is served inline, one at a time.
  module SingleThreadedServer
    private

    def start_thread(sock, &block)
      current = Thread.current
      current[:WEBrickSocket] = sock
      begin
        address = sock.peeraddr
        @logger.debug "accept: #{address[3]}:#{address[1]}"
        call_callback(:AcceptCallback, sock)
        block ? block.call(sock) : run(sock)
      rescue Errno::ENOTCONN, Errno::EPIPE, Errno::ECONNRESET
        @logger.debug 'connection closed by the client'
      rescue StandardError => e
        @logger.error e
      ensure
        @tokens.push(nil)
        current[:WEBrickSocket] = nil
        sock.close unless sock.closed?
      end
      # GenericServer#start adds the result to a ThreadGroup and joins it on the way out.
      current.define_singleton_method(:join) { |*| self }
      current
    end
  end

  # A kept-alive connection would block every other client of the single-threaded server.
  module CloseAfterResponse
    def service(req, res)
      super
    ensure
      res.keep_alive = false
    end
  end

  # WEBrick's request timeouts run on a watchdog thread.
  module NoTimeoutHandler
    def register(_seconds, _exception) = 0
    def cancel(_id) = true
    def terminate = nil
  end

  # RubyGems downloads on a pool of threads and waits for them: run each one to completion instead.
  class InlineThread
    Queue = ::Thread::Queue
    attr_reader :value

    def initialize(*args)
      @value = yield(*args)
    end

    def join(*) = self
  end

  # There is no compiler in the container: say so instead of failing somewhere inside mkmf.
  module NoNativeExtensions
    def build_extensions
      return if @spec.extensions.empty?

      raise Gem::InstallError, "#{@spec.full_name} has a native (C) extension, which cannot be built in OpenWebContainer: " \
                               'only pure Ruby gems and the extensions built into ruby.wasm work'
    end
  end

  # Bundler's worker pool, processing each job as it is enqueued.
  module InlineWorker
    def enq(obj)
      @response_queue.enq(apply_func(obj, 0))
    end

    def stop = nil
  end

  def self.adapt(mod, name)
    case name
    when 'Net::HTTP', 'Gem::Net::HTTP'
      mod.prepend(OWC::HTTP::Client) unless mod.include?(OWC::HTTP::Client)
    when 'Timeout'
      # No watchdog thread: the block runs to completion, time limits are not enforced.
      mod.module_eval do
        def timeout(sec, _klass = nil, _message = nil, &block) = block.call(sec)
        module_function :timeout
      end
    when 'Open3'
      mod.prepend(Open3Sync)
      mod.singleton_class.prepend(Open3Sync)
    when 'WEBrick::GenericServer'
      mod.prepend(SingleThreadedServer)
    when 'WEBrick::HTTPServer'
      mod.prepend(CloseAfterResponse)
    when 'WEBrick::Utils::TimeoutHandler'
      mod.singleton_class.prepend(NoTimeoutHandler)
    when 'Gem::RequestSet'
      mod.const_set(:Thread, InlineThread) unless mod.const_defined?(:Thread, false)
    when 'Gem::Ext::Builder'
      mod.prepend(NoNativeExtensions)
    when 'Bundler::Worker'
      mod.prepend(InlineWorker)
    when 'Gem::RemoteFetcher'
      # RubyGems looks up a DNS SRV record first; there is no DNS here.
      mod.define_method(:api_endpoint) { |uri| uri }
    end
  end

  MODULE_NAME = Module.instance_method(:name)
  ADAPTED = %w[Net::HTTP Gem::Net::HTTP Timeout Open3 WEBrick::GenericServer WEBrick::HTTPServer
               WEBrick::Utils::TimeoutHandler Gem::RemoteFetcher
               Gem::RequestSet Bundler::Worker Gem::Ext::Builder].to_h { |n| [n, true] }.freeze

  TracePoint.new(:end) do |tp|
    name = MODULE_NAME.bind_call(tp.self)
    OWC.adapt(tp.self, name) if ADAPTED[name]
  end.enable
end
