# The `ruby`, `irb`, `gem`, `bundle`, … commands. The WASI build is a library, not an executable:
# the launcher starts the VM and this file does what ruby's main() would.
require 'rubygems'
%w[error_highlight did_you_mean].each do |lib|
  require lib
rescue LoadError
  # optional, as in Ruby's gem prelude
end
require 'owc/rpc'
require 'owc/hooks'
require 'stringio'

module OWC
  AT_EXIT = []
  FILE = __FILE__

  def self.main
    boot = call('boot').first
    Dir.chdir(boot['cwd']) if Dir.exist?(boot['cwd'])
    argv = boot['argv'].map { |a| a.dup.force_encoding(Encoding::UTF_8) }
    STDOUT.sync = true if STDOUT.tty?
    STDERR.sync = true
    case boot['command']
    when 'ruby' then ruby(argv)
    when 'irb' then run_program { repl(argv) }
    when 'gem' then run_program { gem_command(argv) }
    when 'bundle', 'bundler' then run_program { executable('bundler', 'bundle', argv) }
    else run_program { executable(boot['command'], boot['command'], argv) }
    end
  end

  def self.run_program
    status = 0
    begin
      yield
      status = run_at_exit(status)
    rescue SystemExit => e
      status = run_at_exit(e.status)
    rescue Exception => e
      report(e)
      status = run_at_exit(1)
    end
    STDOUT.flush
    STDERR.flush
    Process.exit!(status)
  end

  def self.run_at_exit(status)
    while (handler = AT_EXIT.pop)
      begin
        handler.call
      rescue SystemExit => e
        status = e.status
      rescue Exception => e
        report(e)
        status = 1
      end
    end
    status
  end

  # Ruby's own error report, without the frames of this file and of the eval that loaded it.
  def self.report(error)
    if error.is_a?(SyntaxError)
      STDERR.puts "#{$PROGRAM_NAME}: #{error.message} (SyntaxError)"
    elsif error.backtrace.to_a.empty?
      STDERR.puts "#{$PROGRAM_NAME}: #{error.message} (#{error.class})"
    else
      STDERR.write(own_frames_removed(error.full_message(highlight: STDERR.tty?)))
    end
  end

  def self.own_frames_removed(text)
    text = text.lines.reject { |line| line.match?(/\A\s+(\e\[[\d;]*m)*from (#{Regexp.escape(FILE)}:|eval:1:|\S*:in 'Kernel\.eval')/) }.join
    text.gsub("in '<compiled>'", "in '<main>'")
  end

  USAGE = <<~TEXT
    Usage: ruby [switches] [--] [programfile] [arguments]
      -c  check syntax only        -C dir    cd before running     -e 'code'  one line of script
      -h  show this message        -I dir    add to $LOAD_PATH     -r lib     require a library
      -n  'while gets' loop        -p        like -n, printing $_  -a         autosplit into $F
      -F  split pattern            -l        chomp input lines     -s         switches after the script
      -v  version, verbose mode    -w, -W[n] warning level         --version  version
  TEXT

  def self.ruby(argv)
    o = { e: [], r: [], i: [] }
    $LOAD_PATH.unshift(*ENV.fetch('RUBYLIB', '').split(':').reject(&:empty?).map { |d| File.expand_path(d) })
    # `bundle exec` passes -rbundler/setup to child processes this way.
    env_options = ENV.fetch('RUBYOPT', '').split
    until env_options.empty?
      flag = env_options.shift
      short_options(flag.delete_prefix('-'), env_options, o) if flag.match?(/\A-[IrwWdE]/)
    end
    until argv.empty?
      arg = argv[0]
      break if arg == '-' || !arg.start_with?('-')

      argv.shift
      break if arg == '--'

      case arg
      when '--version' then return finish(RUBY_DESCRIPTION)
      when '--help', '-h' then return finish(USAGE)
      when '--verbose' then o[:version] = true
      when '--debug' then $DEBUG = $VERBOSE = true
      when /\A--enable|\A--disable|\A--yjit|\A--jit|\A--backtrace-limit|\A--encoding/ then next
      when /\A--/ then return fail_usage("invalid option #{arg}")
      else
        short_options(arg[1..], argv, o) or return
      end
    end

    if o[:version]
      STDOUT.puts RUBY_DESCRIPTION
      STDOUT.flush
    end
    $VERBOSE = true if o[:version]
    return finish if o[:version] && o[:e].empty? && argv.empty?

    source, path =
      if !o[:e].empty?
        [o[:e].join("\n"), '-e']
      else
        script = argv.shift
        if script.nil? || script == '-'
          [STDIN.read, '-']
        elsif File.file?(script)
          [File.read(script, mode: 'rb').force_encoding(Encoding::UTF_8), script]
        else
          why = File.directory?(script) ? 'Is a directory' : 'No such file or directory'
          return finish("ruby: #{why} -- #{script} (LoadError)", 1, STDERR)
        end
      end

    $PROGRAM_NAME = path.dup
    ARGV.replace(argv)
    parse_dash_s(ARGV) if o[:s]
    run_program do
      o[:i].each { |dir| $LOAD_PATH.unshift(File.expand_path(dir)) }
      o[:r].each { |lib| require lib }
      execute(source, path, o)
    end
  end

  def self.short_options(flags, argv, o)
    until flags.empty?
      flag = flags[0]
      rest = flags[1..]
      case flag
      when 'e', 'r', 'I', 'C', 'F', 'E'
        value = rest.empty? ? argv.shift : rest
        return fail_usage("no value given for -#{flag}") if value.nil?

        case flag
        when 'e' then o[:e] << value
        when 'r' then o[:r] << value
        when 'I' then o[:i].concat(value.split(':'))
        when 'C' then Dir.chdir(value)
        when 'F' then $; = Regexp.new(value)
        end
        return true
      when 'W'
        level = rest[/\A[0-2]/]
        $VERBOSE = { '0' => nil, '1' => false }.fetch(level, true)
        rest = rest.delete_prefix(level) if level
        rest = '' if rest.start_with?(':')
      when 'w' then $VERBOSE = true
      when 'd' then $DEBUG = $VERBOSE = true
      when 'v' then o[:version] = true
      when 'c', 'n', 'p', 'a', 'l', 's' then o[flag.to_sym] = true
      when 'i' then return fail_usage('in-place editing (-i) is not supported')
      else return fail_usage("invalid option -#{flag}")
      end
      flags = rest
    end
    true
  end

  def self.parse_dash_s(argv)
    while argv[0]&.start_with?('-')
      arg = argv.shift
      break if arg == '--'

      name, value = arg[1..].split('=', 2)
      eval("$#{name.tr('-', '_')} = value || true", TOPLEVEL_BINDING) if name.match?(/\A[\w-]+\z/)
    end
  end

  def self.finish(text = nil, status = 0, io = STDOUT)
    io.puts(text) if text
    STDOUT.flush
    Process.exit!(status)
  end

  def self.fail_usage(message)
    finish("ruby: #{message} (-h will show valid options) (RuntimeError)", 1, STDERR)
  end

  def self.execute(source, path, o)
    if o[:n] || o[:p]
      before = +''
      before << '$\\ = $/; $_ = $_.chomp; ' if o[:l]
      before << '$F = $_.split; ' if o[:a]
      # On one line with the program's first line, so line numbers stay right.
      source = "while gets; #{before}#{source}\n#{'print $_' if o[:p]}\nend"
    end
    real = File.file?(path) ? File.realpath(path) : path
    code = RubyVM::InstructionSequence.compile(source, path, real, 1)
    return STDOUT.puts('Syntax OK') if o[:c]

    define_data(source, real)
    code.eval
  end

  # compile + eval does not set DATA for a script with __END__.
  def self.define_data(source, path)
    marker = source.b.match(/^__END__\r?\n/)
    return unless marker && File.file?(path)

    data = File.open(path, 'r')
    data.seek(marker.end(0))
    Object.const_set(:DATA, data) unless Object.const_defined?(:DATA, false)
  end

  def self.gem_command(argv)
    require 'rubygems/gem_runner'
    require 'rubygems/remote_fetcher'
    $PROGRAM_NAME = 'gem'
    # Generating ri/RDoc takes several times as long as the install itself here.
    if %w[install i update].include?(argv[0]) && argv.none? { |a| a.match?(/\A--?(no-)?(document|doc|ri|rdoc|N)\b/) }
      argv = [argv[0], '--no-document', *argv[1..]]
    end
    Gem::GemRunner.new.run(argv)
  rescue Gem::SystemExitException => e
    exit e.exit_code
  end

  def self.executable(gem_name, name, argv)
    $PROGRAM_NAME = name.dup
    ARGV.replace(argv)
    load Gem.activate_bin_path(gem_name, name, '>= 0')
  end

  # irb itself needs the io-console extension, which this build does not have.
  def self.repl(argv)
    $PROGRAM_NAME = 'irb'
    argv.each_cons(2) { |flag, lib| require lib if flag == '-r' }
    require 'prism'
    scope = TOPLEVEL_BINDING
    buffer = +''
    number = 1
    tty = STDIN.tty?
    STDERR.puts "irb (OpenWebContainer's minimal REPL), Ruby #{RUBY_VERSION}; 'exit' or Ctrl+D to leave" if tty
    loop do
      if tty
        STDOUT.print format('irb(main):%03d%s ', number, buffer.empty? ? '>' : '*')
        STDOUT.flush
      end
      line = STDIN.gets
      number += 1
      break STDOUT.puts if line.nil? && buffer.empty?

      buffer << line.to_s
      break if buffer.strip == 'exit' || buffer.strip == 'quit'
      next buffer.clear if buffer.strip.empty?
      next if line && incomplete?(buffer)

      begin
        value = eval(buffer, scope, '(irb)', 1)
        scope.local_variable_set(:_, value)
        STDOUT.puts "=> #{value.inspect}"
      rescue SystemExit
        raise
      rescue Exception => e
        report(e)
      end
      STDOUT.flush
      buffer.clear
    end
  end

  # Whether every syntax error is one that more input could fix.
  def self.incomplete?(code)
    errors = Prism.parse(code).errors
    !errors.empty? && errors.any? { |e| e.location.start_offset >= code.rstrip.bytesize }
  end
end

module Kernel
  def at_exit(&block)
    OWC::AT_EXIT << block
    block
  end
  module_function :at_exit
end
