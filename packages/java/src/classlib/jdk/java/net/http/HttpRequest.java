package java.net.http;

import java.io.IOException;
import java.net.URI;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.TreeMap;

public class HttpRequest {
    private final Builder settings;

    private HttpRequest(Builder settings) {
        this.settings = settings;
    }

    public static Builder newBuilder() {
        return new Builder();
    }

    public static Builder newBuilder(URI uri) {
        return new Builder().uri(uri);
    }

    public URI uri() {
        return settings.uri;
    }

    public String method() {
        return settings.method;
    }

    public HttpHeaders headers() {
        return new HttpHeaders(settings.headers);
    }

    public Optional<Duration> timeout() {
        return Optional.ofNullable(settings.timeout);
    }

    public Optional<BodyPublisher> bodyPublisher() {
        return Optional.ofNullable(settings.body);
    }

    @Override
    public String toString() {
        return settings.uri + " " + settings.method;
    }

    /** The bytes of a request body. Unlike in the JDK, not a reactive publisher. */
    public static final class BodyPublisher {
        final byte[] bytes;

        BodyPublisher(byte[] bytes) {
            this.bytes = bytes;
        }

        public long contentLength() {
            return bytes.length;
        }
    }

    public static final class BodyPublishers {
        private BodyPublishers() {
        }

        public static BodyPublisher noBody() {
            return new BodyPublisher(new byte[0]);
        }

        public static BodyPublisher ofString(String body) {
            return ofString(body, StandardCharsets.UTF_8);
        }

        public static BodyPublisher ofString(String body, Charset charset) {
            return new BodyPublisher(body.getBytes(charset));
        }

        public static BodyPublisher ofByteArray(byte[] body) {
            return new BodyPublisher(body.clone());
        }

        public static BodyPublisher ofFile(Path path) throws IOException {
            return new BodyPublisher(Files.readAllBytes(path));
        }
    }

    public static final class Builder {
        private URI uri;
        private String method = "GET";
        private BodyPublisher body;
        private Duration timeout;
        private Map<String, List<String>> headers = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);

        public Builder uri(URI uri) {
            String scheme = uri.getScheme();
            if (scheme == null || !scheme.equalsIgnoreCase("http") && !scheme.equalsIgnoreCase("https")) {
                throw new IllegalArgumentException("invalid URI scheme " + scheme);
            }
            this.uri = uri;
            return this;
        }

        public Builder header(String name, String value) {
            headers.computeIfAbsent(name, key -> new ArrayList<>()).add(value);
            return this;
        }

        public Builder headers(String... namesAndValues) {
            for (int i = 0; i + 1 < namesAndValues.length; i += 2) {
                header(namesAndValues[i], namesAndValues[i + 1]);
            }
            return this;
        }

        public Builder setHeader(String name, String value) {
            headers.remove(name);
            return header(name, value);
        }

        public Builder timeout(Duration timeout) {
            this.timeout = timeout;
            return this;
        }

        public Builder version(HttpClient.Version version) {
            return this;
        }

        public Builder GET() {
            return method("GET", null);
        }

        public Builder HEAD() {
            return method("HEAD", null);
        }

        public Builder DELETE() {
            return method("DELETE", null);
        }

        public Builder POST(BodyPublisher body) {
            return method("POST", body);
        }

        public Builder PUT(BodyPublisher body) {
            return method("PUT", body);
        }

        public Builder method(String method, BodyPublisher body) {
            this.method = method;
            this.body = body;
            return this;
        }

        public Builder copy() {
            Builder copy = new Builder();
            copy.uri = uri;
            copy.method = method;
            copy.body = body;
            copy.timeout = timeout;
            headers.forEach((name, values) -> copy.headers.put(name, new ArrayList<>(values)));
            return copy;
        }

        public HttpRequest build() {
            if (uri == null) {
                throw new IllegalStateException("uri is null");
            }
            return new HttpRequest(copy());
        }
    }
}
