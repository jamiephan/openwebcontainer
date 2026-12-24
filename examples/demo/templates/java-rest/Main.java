import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/** A JSON API at /api/books, and the page in public/ that uses it. */
public class Main {
    static final int PORT = 8080;
    static final BookStore books = new BookStore(Path.of("books.json"));

    public static void main(String[] args) throws IOException {
        var server = HttpServer.create(new InetSocketAddress(PORT), 0);
        server.createContext("/", Main::file);
        server.createContext("/api/books", Main::api);
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        server.start();
        System.out.println("Listening on http://localhost:" + PORT);
    }

    static void api(HttpExchange ex) throws IOException {
        System.out.println(ex.getRequestMethod() + " " + ex.getRequestURI());
        try {
            var id = ex.getRequestURI().getPath().replaceFirst("^/api/books/?", "");
            if (id.isEmpty()) {
                switch (ex.getRequestMethod()) {
                    case "GET" -> json(ex, 200, books.all());
                    case "POST" -> json(ex, 201, books.add(body(ex)));
                    default -> error(ex, 405, "Method not allowed");
                }
                return;
            }
            var book = switch (ex.getRequestMethod()) {
                case "GET" -> books.get(Integer.parseInt(id));
                case "PUT" -> books.update(Integer.parseInt(id), body(ex));
                case "DELETE" -> books.remove(Integer.parseInt(id));
                default -> throw new IllegalArgumentException("Use GET, PUT or DELETE");
            };
            if (book.isPresent()) json(ex, 200, book.get());
            else error(ex, 404, "No book " + id);
        } catch (JSONException | IllegalArgumentException e) {
            error(ex, 400, e.getMessage());
        }
    }

    static JSONObject body(HttpExchange ex) throws IOException {
        return new JSONObject(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
    }

    static void json(HttpExchange ex, int status, Object value) throws IOException {
        send(ex, status, "application/json", value.toString().getBytes(StandardCharsets.UTF_8));
    }

    static void error(HttpExchange ex, int status, String message) throws IOException {
        json(ex, status, new JSONObject().put("error", message));
    }

    static void file(HttpExchange ex) throws IOException {
        var path = ex.getRequestURI().getPath();
        var root = Path.of("public");
        var file = root.resolve(path.equals("/") ? "index.html" : path.substring(1)).normalize();
        if (!file.startsWith(root) || !Files.isRegularFile(file)) {
            error(ex, 404, "Not found");
            return;
        }
        var type = switch (path.replaceFirst(".*\\.", "")) {
            case "css" -> "text/css";
            case "js" -> "text/javascript";
            default -> "text/html";
        };
        send(ex, 200, type + "; charset=utf-8", Files.readAllBytes(file));
    }

    static void send(HttpExchange ex, int status, String type, byte[] body) throws IOException {
        ex.getResponseHeaders().set("Content-Type", type);
        ex.sendResponseHeaders(status, body.length == 0 ? -1 : body.length);
        try (var out = ex.getResponseBody()) {
            out.write(body);
        }
    }
}
