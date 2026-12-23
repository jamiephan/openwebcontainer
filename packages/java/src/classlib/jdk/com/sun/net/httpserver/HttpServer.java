package com.sun.net.httpserver;

import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.BindException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executor;
import owc.net.HttpWire;

public class HttpServer {
    private final List<HttpContext> contexts = new ArrayList<>();
    private final List<Socket> connections = new ArrayList<>();
    private ServerSocket socket;
    private Executor executor;
    private boolean started;
    private boolean stopped;
    private int active;

    protected HttpServer() {
    }

    public static HttpServer create() throws IOException {
        return new HttpServer();
    }

    public static HttpServer create(InetSocketAddress address, int backlog) throws IOException {
        HttpServer server = new HttpServer();
        server.bind(address, backlog);
        return server;
    }

    public static HttpServer create(InetSocketAddress address, int backlog, String path, HttpHandler root, Filter... filters)
            throws IOException {
        HttpServer server = create(address, backlog);
        HttpContext context = server.createContext(path, root);
        for (Filter filter : filters) {
            context.getFilters().add(filter);
        }
        return server;
    }

    public void bind(InetSocketAddress address, int backlog) throws IOException {
        if (socket != null) {
            throw new BindException("HttpServer already bound");
        }
        ServerSocket bound = new ServerSocket();
        bound.bind(address, backlog);
        socket = bound;
    }

    public void start() {
        if (socket == null || started || stopped) {
            throw new IllegalStateException("server in wrong state");
        }
        started = true;
        new Thread(this::accept, "HTTP-Dispatcher").start();
    }

    /** Without an executor, handlers run one at a time. */
    public void setExecutor(Executor executor) {
        if (started) {
            throw new IllegalStateException("server already started");
        }
        this.executor = executor;
    }

    public Executor getExecutor() {
        return executor;
    }

    public InetSocketAddress getAddress() {
        return socket == null ? null : (InetSocketAddress) socket.getLocalSocketAddress();
    }

    public HttpContext createContext(String path) {
        return createContext(path, null);
    }

    public HttpContext createContext(String path, HttpHandler handler) {
        if (!path.startsWith("/")) {
            throw new IllegalArgumentException("Illegal value for path or protocol");
        }
        if (indexOf(path) >= 0) {
            throw new IllegalArgumentException("cannot add context to list");
        }
        HttpContext context = new HttpContext(this, path, handler);
        contexts.add(context);
        return context;
    }

    public void removeContext(String path) {
        int index = indexOf(path);
        if (index < 0) {
            throw new IllegalArgumentException("context not found");
        }
        contexts.remove(index);
    }

    public void removeContext(HttpContext context) {
        contexts.remove(context);
    }

    private int indexOf(String path) {
        for (int i = 0; i < contexts.size(); i++) {
            if (contexts.get(i).getPath().equals(path)) {
                return i;
            }
        }
        return -1;
    }

    /** The context whose path is the longest prefix of the request's. */
    private HttpContext find(String path) {
        HttpContext best = null;
        for (HttpContext context : contexts) {
            if (path.startsWith(context.getPath()) && (best == null || context.getPath().length() > best.getPath().length())) {
                best = context;
            }
        }
        return best;
    }

    /** Stop accepting, give running exchanges `delay` seconds to end, then close all connections. */
    public void stop(int delay) {
        if (delay < 0) {
            throw new IllegalArgumentException("negative delay parameter");
        }
        stopped = true;
        try {
            socket.close();
            long deadline = System.currentTimeMillis() + delay * 1000L;
            while (active > 0 && System.currentTimeMillis() < deadline) {
                Thread.sleep(10);
            }
            for (Socket connection : new ArrayList<>(connections)) {
                connection.close();
            }
        } catch (IOException | InterruptedException e) {
            return;
        }
    }

    private void accept() {
        while (!stopped) {
            try {
                Socket connection = socket.accept();
                connections.add(connection);
                Thread thread = new Thread(() -> serve(connection), "HTTP-Connection");
                thread.setDaemon(true);
                thread.start();
            } catch (IOException e) {
                if (!stopped) {
                    e.printStackTrace();
                    return;
                }
            }
        }
    }

    private void serve(Socket connection) {
        try {
            InputStream in = new BufferedInputStream(connection.getInputStream());
            while (!stopped && exchange(connection, in)) {
                continue;
            }
        } catch (IOException e) {
            // The client went away.
        } finally {
            connections.remove(connection);
            try {
                connection.close();
            } catch (IOException e) {
                // Closed is closed.
            }
        }
    }

    /** One request and its response. False if the connection can't be used for another. */
    private boolean exchange(Socket connection, InputStream in) throws IOException {
        String line = HttpWire.readLine(in);
        while (line != null && line.isEmpty()) {
            line = HttpWire.readLine(in);
        }
        if (line == null) {
            return false;
        }
        String[] parts = line.split(" ");
        if (parts.length != 3) {
            reject(connection, 400, "Bad request line");
            return false;
        }
        Headers headers = new Headers();
        for (line = HttpWire.readLine(in); line != null && !line.isEmpty(); line = HttpWire.readLine(in)) {
            int colon = line.indexOf(':');
            if (colon > 0) {
                headers.add(line.substring(0, colon), line.substring(colon + 1).trim());
            }
        }
        InputStream body;
        URI uri;
        try {
            String length = headers.getFirst("Content-Length");
            body = "chunked".equalsIgnoreCase(headers.getFirst("Transfer-Encoding")) ? new HttpWire.ChunkedInput(in)
                    : length != null ? new HttpWire.FixedInput(in, Long.parseLong(length))
                    : new ByteArrayInputStream(new byte[0]);
            uri = new URI(parts[1]);
        } catch (java.net.URISyntaxException | NumberFormatException e) {
            reject(connection, 400, "Bad request");
            return false;
        }
        String persistence = headers.getFirst("Connection");
        boolean keepAlive = parts[2].equals("HTTP/1.1") && !"close".equalsIgnoreCase(persistence);
        if ("100-continue".equalsIgnoreCase(headers.getFirst("Expect"))) {
            connection.getOutputStream().write("HTTP/1.1 100 Continue\r\n\r\n".getBytes(StandardCharsets.UTF_8));
        }
        HttpExchange exchange = new HttpExchange(connection, parts[0], uri, parts[2], headers, body, keepAlive);
        HttpContext context = find(uri.getPath() == null ? "/" : uri.getPath());
        if (context == null || context.getHandler() == null) {
            respond(exchange, 404, "<h1>404 Not Found</h1>No context found for request");
            return exchange.finish();
        }
        exchange.setContext(context);
        handle(exchange, context);
        return exchange.finish();
    }

    /** Run the handler where the executor says, and wait for the end of the exchange. */
    private void handle(HttpExchange exchange, HttpContext context) {
        Object lock = new Object();
        boolean[] done = new boolean[1];
        Runnable task = () -> {
            try {
                new Filter.Chain(context.getFilters(), context.getHandler()).doFilter(exchange);
            } catch (Throwable e) {
                System.err.print("Exception in thread \"" + Thread.currentThread().getName() + "\" ");
                e.printStackTrace();
                fail(exchange);
            } finally {
                synchronized (lock) {
                    done[0] = true;
                    lock.notifyAll();
                }
            }
        };
        active++;
        try {
            if (executor == null) {
                synchronized (this) {
                    task.run();
                }
            } else {
                executor.execute(task);
            }
            synchronized (lock) {
                while (!done[0]) {
                    lock.wait();
                }
            }
            // A handler may leave the response to another thread, which then closes it.
            while (!exchange.isEnded() && !stopped) {
                Thread.sleep(5);
            }
        } catch (InterruptedException e) {
            exchange.close();
        } finally {
            active--;
        }
    }

    private static void fail(HttpExchange exchange) {
        try {
            if (!exchange.headersSent()) {
                exchange.getResponseHeaders().clear();
                respond(exchange, 500, "<h1>500 Internal Server Error</h1>The handler threw an exception; see the server's output.");
            }
        } catch (IOException e) {
            // The client went away.
        }
        exchange.close();
    }

    private static void respond(HttpExchange exchange, int code, String html) throws IOException {
        byte[] bytes = html.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/html; charset=utf-8");
        exchange.sendResponseHeaders(code, bytes.length);
        try (OutputStream out = exchange.getResponseBody()) {
            if (!exchange.getRequestMethod().equals("HEAD")) {
                out.write(bytes);
            }
        }
    }

    private static void reject(Socket connection, int code, String reason) throws IOException {
        String text = "HTTP/1.1 " + code + " " + reason + "\r\nContent-length: 0\r\nConnection: close\r\n\r\n";
        connection.getOutputStream().write(text.getBytes(StandardCharsets.UTF_8));
    }
}
