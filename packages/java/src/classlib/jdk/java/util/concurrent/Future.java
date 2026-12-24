package java.util.concurrent;

public interface Future<V> {
    enum State {
        RUNNING, SUCCESS, FAILED, CANCELLED
    }

    boolean cancel(boolean mayInterruptIfRunning);

    boolean isCancelled();

    boolean isDone();

    V get() throws InterruptedException, ExecutionException;

    V get(long timeout, TimeUnit unit) throws InterruptedException, ExecutionException, TimeoutException;

    default V resultNow() {
        if (!isDone()) {
            throw new IllegalStateException("Task has not completed");
        }
        try {
            return get();
        } catch (InterruptedException | ExecutionException | CancellationException e) {
            throw new IllegalStateException("Task completed with exception");
        }
    }

    default Throwable exceptionNow() {
        if (!isDone()) {
            throw new IllegalStateException("Task has not completed");
        }
        try {
            get();
        } catch (ExecutionException e) {
            return e.getCause();
        } catch (InterruptedException | CancellationException e) {
            throw new IllegalStateException("Task was cancelled");
        }
        throw new IllegalStateException("Task completed with a result");
    }

    default State state() {
        if (!isDone()) {
            return State.RUNNING;
        }
        if (isCancelled()) {
            return State.CANCELLED;
        }
        try {
            get();
            return State.SUCCESS;
        } catch (InterruptedException | ExecutionException | CancellationException e) {
            return State.FAILED;
        }
    }
}
