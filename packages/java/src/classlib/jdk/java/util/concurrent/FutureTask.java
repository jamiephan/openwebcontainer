package java.util.concurrent;

public class FutureTask<V> implements RunnableFuture<V> {
    private final Callable<V> callable;
    private V result;
    private Throwable failure;
    private boolean done;
    private boolean cancelled;
    private Thread runner;

    public FutureTask(Callable<V> callable) {
        if (callable == null) {
            throw new NullPointerException();
        }
        this.callable = callable;
    }

    public FutureTask(Runnable runnable, V result) {
        this(Executors.callable(runnable, result));
    }

    @Override
    public void run() {
        if (done || runner != null) {
            return;
        }
        runner = Thread.currentThread();
        V value = null;
        Throwable error = null;
        try {
            value = callable.call();
        } catch (Throwable e) {
            error = e;
        }
        runner = null;
        finish(value, error, false);
    }

    /** Run without completing, for periodic tasks. False if the task failed or was cancelled. */
    protected boolean runAndReset() {
        if (done) {
            return false;
        }
        try {
            callable.call();
        } catch (Throwable e) {
            finish(null, e, false);
        }
        return !done;
    }

    private synchronized boolean finish(V value, Throwable error, boolean cancel) {
        if (done) {
            return false;
        }
        result = value;
        failure = error;
        cancelled = cancel;
        done = true;
        notifyAll();
        done();
        return true;
    }

    protected void done() {
    }

    @Override
    public boolean cancel(boolean mayInterruptIfRunning) {
        Thread thread = runner;
        if (!finish(null, null, true)) {
            return false;
        }
        if (mayInterruptIfRunning && thread != null) {
            thread.interrupt();
        }
        return true;
    }

    @Override
    public boolean isCancelled() {
        return cancelled;
    }

    @Override
    public boolean isDone() {
        return done;
    }

    @Override
    public synchronized V get() throws InterruptedException, ExecutionException {
        while (!done) {
            wait();
        }
        return report();
    }

    @Override
    public synchronized V get(long timeout, TimeUnit unit) throws InterruptedException, ExecutionException, TimeoutException {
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

    private V report() throws ExecutionException {
        if (cancelled) {
            throw new CancellationException();
        }
        if (failure != null) {
            throw new ExecutionException(failure);
        }
        return result;
    }
}
