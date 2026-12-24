# system, backticks, spawn and IO.popen: WASI has no processes, so these run the command through
# the container's child_process.spawnSync and return when it has finished.
require 'owc/rpc'

module OWC
  class Status
    attr_reader :pid, :exitstatus, :termsig

    def initialize(pid, exitstatus, termsig)
      @pid = pid
      @exitstatus = exitstatus
      @termsig = termsig
    end

    def exited? = !@exitstatus.nil?
    def signaled? = !@termsig.nil?
    def success? = exited? ? @exitstatus.zero? : nil
    def stopped? = false
    def to_i = exited? ? @exitstatus << 8 : @termsig
    def ==(other) = other.respond_to?(:to_i) && to_i == other.to_i
    def inspect = "#<Process::Status: pid #{pid} #{exited? ? "exit #{exitstatus}" : "signal #{termsig}"}>"
    def to_s = "pid #{pid} #{exited? ? "exit #{exitstatus}" : "signal #{termsig}"}"
  end

  def self.quote(word) = "'#{word.to_s.gsub("'") { "'\\''" }}'"

  def self.text(bytes, binmode)
    binmode ? bytes : bytes.force_encoding(Encoding.default_external)
  end

  # Kernel#spawn's calling convention: an optional env Hash, then a command line or argv.
  def self.spawn(cmd, input: nil, out: :inherit, err: :inherit, chdir: nil, **)
    cmd = cmd.dup
    env = cmd.first.is_a?(Hash) ? cmd.shift : {}
    chdir ||= cmd.pop[:chdir] if cmd.last.is_a?(Hash)
    argv =
      if cmd.size > 1
        cmd.map { |c| c.is_a?(Array) ? c[0].to_s : c.to_s }
      elsif cmd.first.to_s.match?(/[*?\[\]{}<>()~&|\\`;$"' \t\n=%#^]/)
        ['/bin/sh', '-c', cmd.first.to_s]
      else
        [cmd.first.to_s]
      end
    full_env = ENV.to_h.merge(env.to_h { |k, v| [k.to_s, v&.to_s] }).compact
    STDOUT.flush
    STDERR.flush
    value, bin = call('spawn', { argv: argv, env: full_env, cwd: File.expand_path(chdir || Dir.pwd), out: out, err: err, stdin: input.nil? ? 'inherit' : 'pipe' }, input)
    status = Status.new(value['pid'], value['status'], value['signal'] && Signal.list[value['signal'].delete_prefix('SIG')])
    $owc_status = status
    [status, bin.byteslice(0, value['stdoutLen']), bin.byteslice(value['stdoutLen'], bin.bytesize), value['error']]
  end
end

# `$?` is otherwise set only by processes that WASI cannot start.
$owc_status = nil
alias $? $owc_status

module Kernel
  def system(*cmd, exception: false, **opts)
    status, _out, _err, error = OWC.spawn(cmd, **opts)
    if error
      raise Errno::ENOENT, cmd.join(' ') if exception

      return nil
    end
    raise "Command failed with exit #{status.exitstatus}: #{cmd.join(' ')}" if exception && !status.success?

    status.success?
  end

  def `(cmd)
    _status, out, _err, error = OWC.spawn([cmd.to_str], out: :capture)
    raise Errno::ENOENT, cmd if error

    OWC.text(out, false)
  end

  def spawn(*) = raise(NotImplementedError, 'spawn cannot run a process in the background from Ruby in OpenWebContainer; use system, backticks or Open3.capture3')
  def exec(*cmd, **opts)
    status, _out, _err, error = OWC.spawn(cmd, **opts)
    raise Errno::ENOENT, cmd.join(' ') if error

    Process.exit!(status.exitstatus || 1)
  end
  module_function :system, :`, :spawn, :exec
end

module Process
  def self.spawn(...) = Kernel.spawn(...)
  def self.exec(...) = Kernel.exec(...)
end

class << IO
  def popen(cmd, mode = 'r', **opts)
    raise NotImplementedError, "IO.popen with mode #{mode.inspect} is not supported in OpenWebContainer (read only)" unless mode.to_s.match?(/\Ar[bt]?(:.*)?\z/)

    env = {}
    cmd = cmd.dup
    env = cmd.shift if cmd.is_a?(Array) && cmd.first.is_a?(Hash)
    _status, out, = OWC.spawn([env, *Array(cmd)], out: :capture, **opts)
    r, w = IO.pipe
    w.write(out)
    w.close
    r.set_encoding(Encoding.default_external)
    return r unless block_given?

    begin
      yield r
    ensure
      r.close unless r.closed?
    end
  end
end

# In-process pipes (WASI has none), e.g. for WEBrick's shutdown notification.
class << IO
  def pipe(*_encodings, **)
    id = OWC.call('pipe').first['id']
    r = IO.new(IO.sysopen("/dev/owc/pipe/#{id}/r", 'rb'), 'rb')
    w = IO.new(IO.sysopen("/dev/owc/pipe/#{id}/w", 'wb'), 'wb')
    w.sync = true
    return [r, w] unless block_given?

    begin
      yield r, w
    ensure
      r.close unless r.closed?
      w.close unless w.closed?
    end
  end
end

# WASI preview1 has no chmod; the container's file system does.
class File
  def self.chmod(mode, *paths)
    paths.each { |p| OWC.call('chmod', path: File.expand_path(p), mode: mode) } if mode
    paths.size
  end

  class << self
    alias lchmod chmod

    def chown(_owner, _group, *paths) = paths.size
    alias lchown chown
  end

  def chmod(mode)
    File.chmod(mode, path)
    0
  end

  def chown(_owner, _group) = 0
  def flock(_operation) = 0
end
