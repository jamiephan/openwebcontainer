# io/nonblock is not built for WASI. read_nonblock/write_nonblock set the flag themselves.
class IO
  def nonblock? = false
  def nonblock=(_value); end

  def nonblock(_value = true)
    yield self
  end
end
