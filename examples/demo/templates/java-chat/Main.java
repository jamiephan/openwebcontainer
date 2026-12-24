import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/** A chat room. Messages arrive with POST and leave as server-sent events, one virtual thread per visitor. */
public class Main {
    static final int PORT = 8080;
    static final Room room = new Room();

    public static void main(String[] args) throws IOException {
        var server = HttpServer.create(new InetSocketAddress(PORT), 0);
        server.createContext("/", ex -> send(ex, 200, "text/html", Files.readString(Path.of("public/index.html"))));
        server.createContext("/style.css", ex -> send(ex, 200, "text/css", Files.readString(Path.of("public/style.css"))));
        server.createContext("/app.js", ex -> send(ex, 200, "text/javascript", Files.readString(Path.of("public/app.js"))));
        server.createContext("/events", Main::events);
        server.createContext("/messages", Main::post);
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        server.start();
        Thread.ofVirtual().start(new Bot(room));
        System.out.println("Listening on http://localhost:" + PORT);
    }

    /** Stays open for as long as the visitor does. */
    static void events(HttpExchange ex) throws IOException {
        ex.getResponseHeaders().set("Content-Type", "text/event-stream");
        ex.getResponseHeaders().set("Cache-Control", "no-cache");
        ex.sendResponseHeaders(200, 0);
        var inbox = room.join();
        try (var out = ex.getResponseBody()) {
            while (true) {
                var message = inbox.poll(10, TimeUnit.SECONDS);
                // A comment when it is quiet: writing is how the server notices that the visitor left.
                var event = message == null ? ": ping\n\n" : "data: " + message.replace("\n", "\ndata: ") + "\n\n";
                out.write(event.getBytes(StandardCharsets.UTF_8));
                out.flush();
            }
        } catch (IOException e) {
            // The visitor left.
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            room.leave(inbox);
        }
    }

    /** The body is `name: text`. */
    static void post(HttpExchange ex) throws IOException {
        var message = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8).strip();
        if (!ex.getRequestMethod().equals("POST") || message.isEmpty() || message.length() > 500) {
            send(ex, 400, "text/plain", "POST up to 500 characters\n");
            return;
        }
        System.out.println(message);
        room.say(message);
        ex.sendResponseHeaders(204, -1);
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
