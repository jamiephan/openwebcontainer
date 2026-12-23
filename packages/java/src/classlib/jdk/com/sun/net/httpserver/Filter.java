package com.sun.net.httpserver;

import java.io.IOException;
import java.util.List;
import java.util.function.Consumer;

public abstract class Filter {
    protected Filter() {
    }

    public static class Chain {
        private final List<Filter> filters;
        private final HttpHandler handler;
        private int next;

        public Chain(List<Filter> filters, HttpHandler handler) {
            this.filters = filters;
            this.handler = handler;
        }

        public void doFilter(HttpExchange exchange) throws IOException {
            if (next < filters.size()) {
                filters.get(next++).doFilter(exchange, this);
            } else {
                handler.handle(exchange);
            }
        }
    }

    public abstract void doFilter(HttpExchange exchange, Chain chain) throws IOException;

    public abstract String description();

    private static Filter of(String description, Consumer<HttpExchange> before, Consumer<HttpExchange> after) {
        return new Filter() {
            @Override
            public void doFilter(HttpExchange exchange, Chain chain) throws IOException {
                before.accept(exchange);
                chain.doFilter(exchange);
                after.accept(exchange);
            }

            @Override
            public String description() {
                return description;
            }
        };
    }

    public static Filter beforeHandler(String description, Consumer<HttpExchange> operation) {
        return of(description, operation, exchange -> {
        });
    }

    public static Filter afterHandler(String description, Consumer<HttpExchange> operation) {
        return of(description, exchange -> {
        }, operation);
    }
}
