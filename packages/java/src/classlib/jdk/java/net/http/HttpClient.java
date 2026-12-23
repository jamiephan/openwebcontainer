package java.net.http;

import java.io.IOException;
import java.net.SocketTimeoutException;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import owc.net.HttpCall;

public class HttpClient implements AutoCloseable {
    public enum Version {
        HTTP_1_1, HTTP_2
    }

    public enum Redirect {
        NEVER, ALWAYS, NORMAL
    }

    private final Redirect redirect;
    private final Executor executor;

    private HttpClient(Builder builder) {
        this.redirect = builder.redirect;
        this.executor = builder.executor;
    }

    public static HttpClient newHttpClient() {
        return newBuilder().build();
    }

    public static Builder newBuilder() {
        return new Builder();
    }

    public <T> HttpResponse<T> send(HttpRequest request, HttpResponse.BodyHandler<T> handler)
            throws IOException, InterruptedException {
        byte[] body = request.bodyPublisher().map(publisher -> publisher.bytes).orElse(null);
        int timeout = request.timeout().map(duration -> (int) duration.toMillis()).orElse(0);
        try {
            HttpCall call = HttpCall.send(request.uri(), request.method(), request.headers().map(), body, redirect != Redirect.NEVER, timeout);
            return new HttpResponse<>(request, call.uri, call.status, new HttpHeaders(call.headers), handler.apply(call.body));
        } catch (SocketTimeoutException e) {
            throw new HttpTimeoutException("request timed out");
        }
    }

    public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest request, HttpResponse.BodyHandler<T> handler) {
        CompletableFuture<HttpResponse<T>> future = new CompletableFuture<>();
        Runnable task = () -> {
            try {
                future.complete(send(request, handler));
            } catch (Throwable e) {
                future.completeExceptionally(e);
            }
        };
        if (executor != null) {
            executor.execute(task);
        } else {
            Thread.ofVirtual().start(task);
        }
        return future;
    }

    public Redirect followRedirects() {
        return redirect;
    }

    public Version version() {
        return Version.HTTP_1_1;
    }

    @Override
    public void close() {
    }

    public static final class Builder {
        private Redirect redirect = Redirect.NEVER;
        private Executor executor;

        public Builder followRedirects(Redirect redirect) {
            this.redirect = redirect;
            return this;
        }

        public Builder executor(Executor executor) {
            this.executor = executor;
            return this;
        }

        public Builder version(Version version) {
            return this;
        }

        public Builder connectTimeout(Duration timeout) {
            return this;
        }

        public HttpClient build() {
            return new HttpClient(this);
        }
    }
}
