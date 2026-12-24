import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.Executors;

/** A to-do list on the JDK's own HTTP server. Run it with `java Main.java`. */
public class Main {
    static final int PORT = 8080;
    static final Tasks tasks = new Tasks();

    public static void main(String[] args) throws IOException {
        tasks.add("Edit Page.java");
        tasks.add("Restart the server");

        var server = HttpServer.create(new InetSocketAddress(PORT), 0);
        server.createContext("/", Main::index);
        server.createContext("/tasks", Main::change);
        server.createContext("/style.css", ex -> send(ex, 200, "text/css", Files.readString(Path.of("public/style.css"))));
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        server.start();
        System.out.println("Listening on http://localhost:" + PORT);
    }

    static void index(HttpExchange ex) throws IOException {
        if (ex.getRequestURI().getPath().equals("/")) {
            send(ex, 200, "text/html", Page.render(tasks.all()));
        } else {
            send(ex, 404, "text/plain", "Not found\n");
        }
    }

    /** POST /tasks with `title=...` adds a task, with `toggle=<id>` ticks it off. */
    static void change(HttpExchange ex) throws IOException {
        if (!ex.getRequestMethod().equals("POST")) {
            send(ex, 405, "text/plain", "Method not allowed\n");
            return;
        }
        var form = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8).split("=", 2);
        var value = form.length == 2 ? URLDecoder.decode(form[1], StandardCharsets.UTF_8).strip() : "";
        if (form[0].equals("toggle") && value.matches("\\d{1,9}")) {
            tasks.toggle(Integer.parseInt(value));
        } else if (form[0].equals("title") && !value.isEmpty()) {
            tasks.add(value);
        }
        // Relative, so that it also works below the path of a preview.
        ex.getResponseHeaders().set("Location", "./");
        ex.sendResponseHeaders(303, -1);
        ex.close();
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
