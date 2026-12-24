require 'sinatra'
require 'json'

set :port, 4567

NOTES = ['Sinatra is running on CRuby, in your browser.']

helpers do
  def h(text) = Rack::Utils.escape_html(text)
end

get '/' do
  erb :index
end

post '/notes' do
  NOTES << params[:note].to_s.strip unless params[:note].to_s.strip.empty?
  redirect to('/')
end

get '/api/notes' do
  content_type :json
  JSON.generate(NOTES)
end
