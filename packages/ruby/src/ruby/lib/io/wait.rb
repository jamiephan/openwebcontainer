# io/wait is not built for WASI; core IO already has wait_readable/wait_writable.
class IO
  def ready? = !IO.select([self], nil, nil, 0).nil?
end
