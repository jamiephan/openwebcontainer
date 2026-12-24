require 'roda'
require 'securerandom'

# Signs and encrypts the session cookie. Generated on first start and kept out of git.
secret_file = File.join(__dir__, '.session_secret')
File.write(secret_file, SecureRandom.hex(64)) unless File.exist?(secret_file)
SESSION_SECRET = File.read(secret_file)

Todo = Struct.new(:id, :title, :done)

class App < Roda
  TODOS = [Todo.new(1, 'Read the routing tree in app.rb', false)]

  plugin :render, escape: true
  plugin :public
  plugin :sessions, secret: SESSION_SECRET
  plugin :route_csrf
  plugin :flash

  route do |r|
    r.public
    check_csrf!

    r.root do
      session['visits'] = session.fetch('visits', 0) + 1
      view 'index'
    end

    r.on 'todos' do
      r.post true do
        title = r.params['title'].to_s.strip
        if title.empty?
          flash['notice'] = 'Write something first.'
        else
          TODOS << Todo.new(TODOS.map(&:id).max.to_i + 1, title, false)
          flash['notice'] = "Added “#{title}”."
        end
        r.redirect '/'
      end

      r.on Integer do |id|
        todo = TODOS.find { |t| t.id == id }
        next unless todo

        r.post 'toggle' do
          todo.done = !todo.done
          r.redirect '/'
        end

        r.post 'delete' do
          TODOS.delete(todo)
          r.redirect '/'
        end
      end
    end

    r.get 'about' do
      view 'about'
    end
  end
end
