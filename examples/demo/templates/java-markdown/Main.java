import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.Executors;

/** Serves the Markdown files in content/. They are read on every request: edit one and reload. */
public class Main {
    static final int PORT = 8080;
    static final Site site = new Site(Path.of("content"), Path.of("templates/page.mustache"));

    public static void main(String[] args) throws IOException {
        var server = HttpServer.create(new InetSocketAddress(PORT), 0);
        server.createContext("/", Main::page);
        server.createContext("/style.css", ex -> send(ex, 200, "text/css", Files.readString(Path.of("public/style.css"))));
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        server.start();
        System.out.println("Listening on http://localhost:" + PORT);
    }

    static void page(HttpExchange ex) throws IOException {
        var name = ex.getRequestURI().getPath().substring(1);
        var html = site.render(name.isEmpty() ? "index" : name);
        if (html.isPresent()) send(ex, 200, "text/html", html.get());
        else send(ex, 404, "text/plain", "Not found\n");
    }

    static void send(HttpExchange ex, int status, String type, String body) throws IOException {
        var bytes = body.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", type + "; charset=utf-8");
        ex.sendResponseHeaders(status, bytes.length);
        try (var out = ex.getResponseBody()) {
            out.write(bytes);
        }
    }
}
