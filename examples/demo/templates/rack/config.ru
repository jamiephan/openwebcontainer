require_relative 'app'

# Middleware wraps the app: each one sees the request on the way in and the response on the way out.
class Timing
  def initialize(app)
    @app = app
  end

  def call(env)
    started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    status, headers, body = @app.call(env)
    headers['x-runtime'] = format('%.4f', Process.clock_gettime(Process::CLOCK_MONOTONIC) - started)
    [status, headers, body]
  end
end

use Timing
use Rack::Static, urls: ['/style.css'], root: 'public'
run Guestbook.new
