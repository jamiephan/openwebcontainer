package com.sun.net.httpserver;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import owc.net.HttpWire;
import owc.rt.Host;

public class HttpExchange implements AutoCloseable {
    private final Socket socket;
    private final String method;
    private final URI uri;
    private final String protocol;
    private final Headers requestHeaders;
    private final Headers responseHeaders = new Headers();
    private final InputStream rawInput;
    private final Map<String, Object> attributes = new HashMap<>();
    private final Body body = new Body();
    private InputStream input;
    private OutputStream output = body;
    private HttpContext context;
    private int code = -1;
    /** Whether the client may send another request on this connection. */
    private boolean keepAlive;
    private boolean closed;

    HttpExchange(Socket socket, String method, URI uri, String protocol, Headers headers, InputStream body, boolean keepAlive) {
        this.socket = socket;
        this.method = method;
        this.uri = uri;
        this.protocol = protocol;
        this.requestHeaders = headers;
        this.rawInput = body;
        this.input = body;
        this.keepAlive = keepAlive;
    }

    /** The response body: nothing may be written before the headers. */
    private final class Body extends OutputStream {
        private OutputStream out;
        /** Bytes still to be written; -1 when not known in advance. */
        private long left;
        private boolean ended;

        @Override
        public void write(int b) throws IOException {
            write(new byte[] { (byte) b }, 0, 1);
        }

        @Override
        public void write(byte[] b, int offset, int length) throws IOException {
            if (code < 0) {
                throw new IOException("response headers not sent yet");
            }
            if (ended) {
                throw new IOException("stream is closed");
            }
            if (left >= 0 && length > left) {
                throw new IOException("too many bytes to write to stream");
            }
            if (length > 0) {
                out.write(b, offset, length);
                if (left >= 0) {
                    left -= length;
                }
            }
        }

        @Override
        public void close() throws IOException {
            if (ended || code < 0) {
                return;
            }
            ended = true;
            if (left > 0) {
                keepAlive = false;
                HttpExchange.this.close();
                throw new IOException("insufficient bytes written");
            }
            if (left < 0) {
                out.close();
            }
        }
    }

    public Headers getRequestHeaders() {
        return requestHeaders;
    }

    public Headers getResponseHeaders() {
        return responseHeaders;
    }

    public URI getRequestURI() {
        return uri;
    }

    public String getRequestMethod() {
        return method;
    }

    public HttpContext getHttpContext() {
        return context;
    }

    void setContext(HttpContext context) {
        this.context = context;
    }

    public InputStream getRequestBody() {
        return input;
    }

    public OutputStream getResponseBody() {
        return output;
    }

    public void setStreams(InputStream in, OutputStream out) {
        if (in != null) {
            input = in;
        }
        if (out != null) {
            output = out;
        }
    }

    /** Length: the body's size, 0 if it is not known (sent in chunks), -1 for no body. */
    public void sendResponseHeaders(int code, long length) throws IOException {
        if (this.code >= 0) {
            throw new IOException("headers already sent");
        }
        this.code = code;
        OutputStream out = socket.getOutputStream();
        boolean noBody = code < 200 || code == 204 || code == 304 || length < 0;
        boolean head = method.equals("HEAD");
        boolean chunked = !noBody && !head && length == 0 && protocol.equals("HTTP/1.1");
        responseHeaders.set("Date", Host.httpDate());
        if (chunked) {
            responseHeaders.set("Transfer-encoding", "chunked");
        } else if (noBody) {
            if (code != 304 && code != 204 && code >= 200 && !head) {
                responseHeaders.set("Content-length", "0");
            }
        } else if (length > 0) {
            responseHeaders.set("Content-length", Long.toString(length));
        } else if (!head) {
            keepAlive = false; // HTTP/1.0: the end of the connection ends the body
        }
        if (!keepAlive) {
            responseHeaders.set("Connection", "close");
        }
        StringBuilder text = new StringBuilder("HTTP/1.1 " + code + " " + reason(code) + "\r\n");
        for (Map.Entry<String, List<String>> header : responseHeaders.entrySet()) {
            for (String value : header.getValue()) {
                text.append(header.getKey()).append(": ").append(value).append("\r\n");
            }
        }
        out.write(text.append("\r\n").toString().getBytes(StandardCharsets.UTF_8));
        body.out = chunked ? new HttpWire.ChunkedOutput(out) : out;
        body.left = noBody || head ? 0 : length == 0 ? -1 : length;
        if (body.left < 0 && !chunked) {
            // Until the connection closes: closing this stream must not end it twice.
            body.out = out;
        }
        body.ended = noBody || head;
    }

    /** Whether the response is complete and the request read, so that the connection can be used again. */
    boolean finish() throws IOException {
        if (code < 0) {
            return false;
        }
        output.close();
        if (!keepAlive || closed || !body.ended) {
            return false;
        }
        byte[] rest = new byte[4096];
        while (rawInput.read(rest, 0, rest.length) >= 0) {
            continue;
        }
        return true;
    }

    boolean isEnded() {
        return closed || body.ended;
    }

    boolean headersSent() {
        return code >= 0;
    }

    @Override
    public void close() {
        if (!closed) {
            try {
                if (code >= 0 && !body.ended && body.left <= 0) {
                    body.close();
                } else if (!body.ended) {
                    keepAlive = false;
                }
            } catch (IOException e) {
                keepAlive = false;
            }
            closed = !keepAlive;
        }
    }

    public InetSocketAddress getRemoteAddress() {
        return (InetSocketAddress) socket.getRemoteSocketAddress();
    }

    public InetSocketAddress getLocalAddress() {
        return (InetSocketAddress) socket.getLocalSocketAddress();
    }

    public int getResponseCode() {
        return code;
    }

    public String getProtocol() {
        return protocol;
    }

    public Object getAttribute(String name) {
        return attributes.get(name);
    }

    public void setAttribute(String name, Object value) {
        attributes.put(name, value);
    }

    private static String reason(int code) {
        switch (code) {
            case 100: return "Continue";
            case 200: return "OK";
            case 201: return "Created";
            case 202: return "Accepted";
            case 204: return "No Content";
            case 206: return "Partial Content";
            case 301: return "Moved Permanently";
            case 302: return "Found";
            case 303: return "See Other";
            case 304: return "Not Modified";
            case 307: return "Temporary Redirect";
            case 308: return "Permanent Redirect";
            case 400: return "Bad Request";
            case 401: return "Unauthorized";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 405: return "Method Not Allowed";
            case 409: return "Conflict";
            case 413: return "Content Too Large";
            case 415: return "Unsupported Media Type";
            case 429: return "Too Many Requests";
            case 500: return "Internal Server Error";
            case 501: return "Not Implemented";
            case 503: return "Service Unavailable";
            default: return "";
        }
    }
}
