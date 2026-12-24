package owc.net;

import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import owc.rt.Host;

/**
 * One HTTP request, for java.net.http.HttpClient and java.net.URL. Servers in the container are
 * reached with a socket, so that they may run in this same program; the browser does the others.
 */
public final class HttpCall {
    public final int status;
    public final Map<String, List<String>> headers = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
    public final byte[] body;
    public final URI uri;

    private HttpCall(int status, String[] headers, byte[] body, URI uri) {
        this.status = status;
        this.body = body;
        this.uri = uri;
        for (int i = 0; i + 1 < headers.length; i += 2) {
            this.headers.computeIfAbsent(headers[i], name -> new ArrayList<>()).add(headers[i + 1]);
        }
    }

    public static HttpCall send(URI uri, String method, Map<String, List<String>> headers, byte[] body, boolean follow, int timeout)
            throws IOException {
        URI at = uri;
        String verb = method;
        byte[] content = body;
        for (int redirects = 0;; redirects++) {
            HttpCall call = isLocal(at) ? local(at, verb, headers, content, timeout) : remote(at, verb, headers, content);
            List<String> location = call.headers.get("location");
            if (!follow || call.status < 301 || call.status > 308 || call.status == 304 || location == null || redirects == 20) {
                return call;
            }
            at = at.resolve(location.get(0));
            if (call.status == 303 || call.status < 303 && verb.equals("POST")) {
                verb = "GET";
                content = null;
            }
        }
    }

    private static boolean isLocal(URI uri) {
        String host = uri.getHost();
        if (host == null || !"http".equalsIgnoreCase(uri.getScheme()) && !"https".equalsIgnoreCase(uri.getScheme())) {
            throw new IllegalArgumentException("not an http URI: " + uri);
        }
        return host.equals("localhost") || host.equals("127.0.0.1") || host.equals("0.0.0.0") || host.equals("[::1]");
    }

    private static HttpCall remote(URI uri, String method, Map<String, List<String>> headers, byte[] body) throws IOException {
        StringBuilder list = new StringBuilder();
        for (Map.Entry<String, List<String>> header : headers.entrySet()) {
            list.append(header.getKey()).append('\0').append(String.join(", ", header.getValue())).append('\0');
        }
        int status = Host.fetch(uri.toString(), method, list.toString(), body);
        if (status < 0) {
            throw Host.ioException();
        }
        return new HttpCall(status, Host.resultHeaders(), Host.resultBytes(0), uri);
    }

    private static HttpCall local(URI uri, String method, Map<String, List<String>> headers, byte[] body, int timeout)
            throws IOException {
        int port = uri.getPort() >= 0 ? uri.getPort() : 80;
        Map<String, String> sent = new LinkedHashMap<>();
        sent.put("Host", uri.getHost() + ":" + port);
        sent.put("Connection", "close");
        sent.put("User-Agent", "Java-http-client/" + System.getProperty("java.version"));
        if (body != null) {
            sent.put("Content-Length", Integer.toString(body.length));
        }
        headers.forEach((name, values) -> sent.put(name, String.join(", ", values)));
        String path = uri.getRawPath() == null || uri.getRawPath().isEmpty() ? "/" : uri.getRawPath();
        StringBuilder head = new StringBuilder(method + " " + path + (uri.getRawQuery() != null ? "?" + uri.getRawQuery() : "") + " HTTP/1.1\r\n");
        sent.forEach((name, value) -> head.append(name).append(": ").append(value).append("\r\n"));
        ByteArrayOutputStream message = new ByteArrayOutputStream();
        message.write(head.append("\r\n").toString().getBytes(StandardCharsets.UTF_8));
        if (body != null) {
            message.write(body);
        }
        try (Socket socket = new Socket(uri.getHost(), port)) {
            socket.setSoTimeout(timeout);
            socket.getOutputStream().write(message.toByteArray());
            return receive(new BufferedInputStream(socket.getInputStream()), method, uri);
        }
    }

    private static HttpCall receive(InputStream in, String method, URI uri) throws IOException {
        while (true) {
            String line = HttpWire.readLine(in);
            if (line == null) {
                throw new IOException("HTTP/1.1 header parser received no bytes");
            }
            int status = Integer.parseInt(line.split(" ")[1]);
            List<String> headers = new ArrayList<>();
            long length = -1;
            boolean chunked = false;
            for (line = HttpWire.readLine(in); line != null && !line.isEmpty(); line = HttpWire.readLine(in)) {
                int colon = line.indexOf(':');
                String name = line.substring(0, colon);
                String value = line.substring(colon + 1).trim();
                headers.add(name);
                headers.add(value);
                if (name.equalsIgnoreCase("content-length")) {
                    length = Long.parseLong(value);
                } else if (name.equalsIgnoreCase("transfer-encoding") && value.equalsIgnoreCase("chunked")) {
                    chunked = true;
                }
            }
            if (status < 200) {
                continue; // informational: the response follows
            }
            InputStream body = in;
            if (method.equals("HEAD") || status == 204 || status == 304) {
                body = new ByteArrayInputStream(new byte[0]);
            } else if (chunked) {
                body = new HttpWire.ChunkedInput(in);
            } else if (length >= 0) {
                body = new HttpWire.FixedInput(in, length);
            }
            return new HttpCall(status, headers.toArray(new String[0]), body.readAllBytes(), uri);
        }
    }
}
