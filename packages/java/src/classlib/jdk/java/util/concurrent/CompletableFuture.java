package java.util.concurrent;

import java.util.ArrayList;
import java.util.List;
import java.util.function.BiConsumer;
import java.util.function.BiFunction;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.Supplier;

public class CompletableFuture<T> implements Future<T>, CompletionStage<T> {
    /** Where the async methods run: a daemon thread per task, as threads cost next to nothing here. */
    private static final Executor ASYNC = task -> Thread.ofVirtual().start(task);

    private T result;
    private Throwable failure;
    private boolean done;
    private List<Runnable> dependents = new ArrayList<>();

    public static <U> CompletableFuture<U> supplyAsync(Supplier<U> supplier) {
        return supplyAsync(supplier, ASYNC);
    }

    public static <U> CompletableFuture<U> supplyAsync(Supplier<U> supplier, Executor executor) {
        CompletableFuture<U> future = new CompletableFuture<>();
        executor.execute(() -> future.fill(supplier));
        return future;
    }

    public static CompletableFuture<Void> runAsync(Runnable task) {
        return runAsync(task, ASYNC);
    }

    public static CompletableFuture<Void> runAsync(Runnable task, Executor executor) {
        return supplyAsync(() -> {
            task.run();
            return null;
        }, executor);
    }

    public static <U> CompletableFuture<U> completedFuture(U value) {
        CompletableFuture<U> future = new CompletableFuture<>();
        future.complete(value);
        return future;
    }

    public static <U> CompletableFuture<U> failedFuture(Throwable failure) {
        CompletableFuture<U> future = new CompletableFuture<>();
        future.completeExceptionally(failure);
        return future;
    }

    public static CompletableFuture<Void> allOf(CompletableFuture<?>... futures) {
        CompletableFuture<Void> all = new CompletableFuture<>();
        int[] left = { futures.length };
        Throwable[] error = new Throwable[1];
        if (futures.length == 0) {
            all.complete(null);
        }
        for (CompletableFuture<?> future : futures) {
            future.onDone(() -> {
                if (future.failure != null && error[0] == null) {
                    error[0] = wrap(future.failure);
                }
                if (--left[0] == 0) {
                    all.finish(null, error[0]);
                }
            });
        }
        return all;
    }

    public static CompletableFuture<Object> anyOf(CompletableFuture<?>... futures) {
        CompletableFuture<Object> any = new CompletableFuture<>();
        for (CompletableFuture<?> future : futures) {
            future.onDone(() -> any.finish(future.result, future.failure == null ? null : wrap(future.failure)));
        }
        return any;
    }

    private static Throwable wrap(Throwable e) {
        return e instanceof CompletionException ? e : new CompletionException(e);
    }

    private void fill(Supplier<? extends T> supplier) {
        T value;
        try {
            value = supplier.get();
        } catch (Throwable e) {
            finish(null, wrap(e));
            return;
        }
        finish(value, null);
    }

    private boolean finish(T value, Throwable error) {
        List<Runnable> waiting;
        synchronized (this) {
            if (done) {
                return false;
            }
            result = value;
            failure = error;
            done = true;
            waiting = dependents;
            dependents = null;
            notifyAll();
        }
        for (Runnable dependent : waiting) {
            dependent.run();
        }
        return true;
    }

    private void onDone(Runnable action) {
        if (done) {
            action.run();
        } else {
            dependents.add(action);
        }
    }

    /** A future for what `fn` makes of this one's outcome, run by `executor` (null: whoever completes this). */
    private <U> CompletableFuture<U> then(Executor executor, boolean onlyIfOk, Supplier<? extends U> fn) {
        CompletableFuture<U> next = new CompletableFuture<>();
        onDone(() -> {
            if (onlyIfOk && failure != null) {
                next.finish(null, wrap(failure));
            } else if (executor == null) {
                next.fill(fn);
            } else {
                executor.execute(() -> next.fill(fn));
            }
        });
        return next;
    }

    public boolean complete(T value) {
        return finish(value, null);
    }

    public boolean completeExceptionally(Throwable e) {
        return finish(null, e);
    }

    @Override
    public <U> CompletableFuture<U> thenApply(Function<? super T, ? extends U> fn) {
        return then(null, true, () -> fn.apply(result));
    }

    @Override
    public <U> CompletableFuture<U> thenApplyAsync(Function<? super T, ? extends U> fn) {
        return thenApplyAsync(fn, ASYNC);
    }

    public <U> CompletableFuture<U> thenApplyAsync(Function<? super T, ? extends U> fn, Executor executor) {
        return then(executor, true, () -> fn.apply(result));
    }

    @Override
    public CompletableFuture<Void> thenAccept(Consumer<? super T> action) {
        return then(null, true, () -> {
            action.accept(result);
            return null;
        });
    }

    @Override
    public CompletableFuture<Void> thenAcceptAsync(Consumer<? super T> action) {
        return then(ASYNC, true, () -> {
            action.accept(result);
            return null;
        });
    }

    @Override
    public CompletableFuture<Void> thenRun(Runnable action) {
        return then(null, true, () -> {
            action.run();
            return null;
        });
    }

    @Override
    public <U> CompletableFuture<U> thenCompose(Function<? super T, ? extends CompletionStage<U>> fn) {
        CompletableFuture<U> next = new CompletableFuture<>();
        onDone(() -> {
            if (failure != null) {
                next.finish(null, wrap(failure));
                return;
            }
            try {
                CompletableFuture<U> inner = fn.apply(result).toCompletableFuture();
                inner.onDone(() -> next.finish(inner.result, inner.failure == null ? null : wrap(inner.failure)));
            } catch (Throwable e) {
                next.finish(null, wrap(e));
            }
        });
        return next;
    }

    @Override
    public <U, V> CompletableFuture<V> thenCombine(CompletionStage<? extends U> other,
            BiFunction<? super T, ? super U, ? extends V> fn) {
        return thenCompose(a -> other.toCompletableFuture().thenApply(b -> fn.apply(a, b)));
    }

    @Override
    public CompletableFuture<T> exceptionally(Function<Throwable, ? extends T> fn) {
        return then(null, false, () -> failure == null ? result : fn.apply(failure));
    }

    @Override
    public <U> CompletableFuture<U> handle(BiFunction<? super T, Throwable, ? extends U> fn) {
        return then(null, false, () -> fn.apply(result, failure));
    }

    @Override
    public CompletableFuture<T> whenComplete(BiConsumer<? super T, ? super Throwable> action) {
        CompletableFuture<T> next = new CompletableFuture<>();
        onDone(() -> {
            Throwable error = failure == null ? null : wrap(failure);
            try {
                action.accept(result, failure);
            } catch (Throwable e) {
                error = error != null ? error : wrap(e);
            }
            next.finish(result, error);
        });
        return next;
    }

    public CompletableFuture<T> orTimeout(long timeout, TimeUnit unit) {
        ASYNC.execute(() -> {
            try {
                get(timeout, unit);
            } catch (TimeoutException e) {
                completeExceptionally(e);
            } catch (InterruptedException | ExecutionException | CancellationException e) {
                return;
            }
        });
        return this;
    }

    public CompletableFuture<T> completeOnTimeout(T value, long timeout, TimeUnit unit) {
        ASYNC.execute(() -> {
            try {
                get(timeout, unit);
            } catch (TimeoutException e) {
                complete(value);
            } catch (InterruptedException | ExecutionException | CancellationException e) {
                return;
            }
        });
        return this;
    }

    @Override
    public CompletableFuture<T> toCompletableFuture() {
        return this;
    }

    @Override
    public boolean cancel(boolean mayInterruptIfRunning) {
        return finish(null, new CancellationException()) || isCancelled();
    }

    @Override
    public boolean isCancelled() {
        return failure instanceof CancellationException;
    }

    @Override
    public boolean isDone() {
        return done;
    }

    public boolean isCompletedExceptionally() {
        return failure != null;
    }

    public T getNow(T valueIfAbsent) {
        return done ? join() : valueIfAbsent;
    }

    public synchronized T join() {
        while (!done) {
            try {
                wait();
            } catch (InterruptedException e) {
                continue;
            }
        }
        if (failure instanceof CancellationException) {
            throw (CancellationException) failure;
        }
        if (failure != null) {
            throw (CompletionException) wrap(failure);
        }
        return result;
    }

    @Override
    public synchronized T get() throws InterruptedException, ExecutionException {
        while (!done) {
            wait();
        }
        return report();
    }

    @Override
    public synchronized T get(long timeout, TimeUnit unit) throws InterruptedException, ExecutionException, TimeoutException {
        long deadline = System.currentTimeMillis() + unit.toMillis(timeout);
        while (!done) {
            long left = deadline - System.currentTimeMillis();
            if (left <= 0) {
                throw new TimeoutException();
            }
            wait(left);
        }
        return report();
    }

    private T report() throws ExecutionException {
        if (failure instanceof CancellationException) {
            throw (CancellationException) failure;
        }
        if (failure != null) {
            throw new ExecutionException(failure instanceof CompletionException && failure.getCause() != null
                    ? failure.getCause() : failure);
        }
        return result;
    }
}
