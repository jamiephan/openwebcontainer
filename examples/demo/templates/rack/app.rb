require 'rack'

# A Rack application is any object whose `call` takes the environment and returns
# [status, headers, body].
class Guestbook
  Entry = Struct.new(:name, :message, :at)

  def initialize
    @entries = []
  end

  def call(env)
    request = Rack::Request.new(env)

    case [request.request_method, request.path_info]
    in ['GET', '/'] then page(request)
    in ['POST', '/sign'] then sign(request)
    in ['GET', '/env'] then text(env.reject { |key, _| key.start_with?('rack.') }.map { |k, v| "#{k}=#{v}" }.sort.join("\n"))
    else [404, { 'content-type' => 'text/plain' }, ['Not found']]
    end
  end

  private

  def h(value) = Rack::Utils.escape_html(value)

  def sign(request)
    name = request.params['name'].to_s.strip
    message = request.params['message'].to_s.strip
    response = Rack::Response.new
    unless name.empty? || message.empty?
      @entries.unshift(Entry.new(name, message, Time.now))
      response.set_cookie('name', value: name, path: '/')
    end
    response.redirect('/', 303)
    response.finish
  end

  def text(body) = [200, { 'content-type' => 'text/plain; charset=utf-8' }, [body]]

  def page(request)
    entries = @entries.map do |entry|
      "<li><strong>#{h(entry.name)}</strong> <time>#{entry.at.strftime('%H:%M:%S')}</time><br>#{h(entry.message)}</li>"
    end

    body = <<~HTML
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>Rack guestbook</title>
          <link rel="stylesheet" href="style.css">
        </head>
        <body>
          <main>
            <h1>Rack guestbook</h1>
            <p>Plain Rack #{Rack.release} on Ruby #{RUBY_VERSION}, no framework.</p>
            <form method="post" action="sign">
              <input name="name" placeholder="Your name" value="#{h(request.cookies['name'])}" required>
              <input name="message" placeholder="Say something" autocomplete="off" required>
              <button>Sign</button>
            </form>
            <ul>#{entries.empty? ? '<li>No entries yet.</li>' : entries.join}</ul>
            <p><a href="env">See the Rack environment</a></p>
          </main>
        </body>
      </html>
    HTML
    [200, { 'content-type' => 'text/html; charset=utf-8' }, [body]]
  end
end
