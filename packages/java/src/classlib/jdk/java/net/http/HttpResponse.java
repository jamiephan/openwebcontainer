package java.net.http;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.stream.Stream;

public final class HttpResponse<T> {
    private final HttpRequest request;
    private final URI uri;
    private final int status;
    private final HttpHeaders headers;
    private final T body;

    HttpResponse(HttpRequest request, URI uri, int status, HttpHeaders headers, T body) {
        this.request = request;
        this.uri = uri;
        this.status = status;
        this.headers = headers;
        this.body = body;
    }

    public int statusCode() {
        return status;
    }

    public HttpHeaders headers() {
        return headers;
    }

    public T body() {
        return body;
    }

    public URI uri() {
        return uri;
    }

    public HttpRequest request() {
        return request;
    }

    public HttpClient.Version version() {
        return HttpClient.Version.HTTP_1_1;
    }

    @Override
    public String toString() {
        return "(" + request.method() + " " + uri + ") " + status;
    }

    /** Makes a body from the bytes received. Unlike in the JDK, called once with all of them. */
    public interface BodyHandler<T> {
        T apply(byte[] bytes) throws IOException;
    }

    public static final class BodyHandlers {
        private BodyHandlers() {
        }

        public static BodyHandler<String> ofString() {
            return ofString(StandardCharsets.UTF_8);
        }

        public static BodyHandler<String> ofString(Charset charset) {
            return bytes -> new String(bytes, charset);
        }

        public static BodyHandler<byte[]> ofByteArray() {
            return bytes -> bytes;
        }

        public static BodyHandler<InputStream> ofInputStream() {
            return ByteArrayInputStream::new;
        }

        public static BodyHandler<Stream<String>> ofLines() {
            return bytes -> new String(bytes, StandardCharsets.UTF_8).lines();
        }

        public static BodyHandler<Path> ofFile(Path path) {
            return bytes -> Files.write(path, bytes);
        }

        public static BodyHandler<Void> discarding() {
            return bytes -> null;
        }
    }
}
