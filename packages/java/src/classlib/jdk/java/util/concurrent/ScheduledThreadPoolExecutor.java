package java.util.concurrent;

import java.util.ArrayList;
import java.util.List;
import java.util.PriorityQueue;

public class ScheduledThreadPoolExecutor extends AbstractExecutorService implements ScheduledExecutorService {
    private final int size;
    private final ThreadFactory factory;
    private final PriorityQueue<Task<?>> queue = new PriorityQueue<>();
    private final List<Thread> workers = new ArrayList<>();
    private long sequence;
    private boolean shutdown;

    public ScheduledThreadPoolExecutor(int size) {
        this(size, Executors.defaultThreadFactory());
    }

    public ScheduledThreadPoolExecutor(int size, ThreadFactory factory) {
        this.size = Math.max(1, size);
        this.factory = factory;
    }

    private final class Task<V> extends FutureTask<V> implements ScheduledFuture<V> {
        private final long order = sequence++;
        /** Milliseconds between runs: from start to start if positive, from end to start if negative. */
        private final long period;
        private long time;

        Task(Callable<V> callable, long delay, long period) {
            super(callable);
            this.time = System.currentTimeMillis() + Math.max(0, delay);
            this.period = period;
        }

        @Override
        public long getDelay(TimeUnit unit) {
            return unit.convert(time - System.currentTimeMillis(), TimeUnit.MILLISECONDS);
        }

        @Override
        public int compareTo(Delayed other) {
            Task<?> task = (Task<?>) other;
            return time != task.time ? Long.compare(time, task.time) : Long.compare(order, task.order);
        }

        @Override
        public boolean cancel(boolean mayInterruptIfRunning) {
            boolean cancelled = super.cancel(mayInterruptIfRunning);
            synchronized (ScheduledThreadPoolExecutor.this) {
                queue.remove(this);
                ScheduledThreadPoolExecutor.this.notifyAll();
            }
            return cancelled;
        }

        @Override
        public void run() {
            if (period == 0) {
                super.run();
            } else if (runAndReset()) {
                time = period > 0 ? time + period : System.currentTimeMillis() - period;
                synchronized (ScheduledThreadPoolExecutor.this) {
                    if (!shutdown) {
                        queue.add(this);
                        ScheduledThreadPoolExecutor.this.notify();
                    }
                }
            }
        }
    }

    private synchronized <V> Task<V> add(Task<V> task) {
        if (shutdown) {
            throw new RejectedExecutionException("Task " + task + " rejected from " + this);
        }
        queue.add(task);
        if (workers.size() < size) {
            Thread thread = factory.newThread(this::work);
            workers.add(thread);
            thread.start();
        }
        notify();
        return task;
    }

    private void work() {
        for (Task<?> task = take(); task != null; task = take()) {
            task.run();
        }
        synchronized (this) {
            workers.remove(Thread.currentThread());
            notifyAll();
        }
    }

    private synchronized Task<?> take() {
        while (true) {
            Task<?> next = queue.peek();
            long left = next == null ? 0 : next.time - System.currentTimeMillis();
            if (next != null && left <= 0) {
                return queue.poll();
            }
            if (next == null && shutdown) {
                return null;
            }
            try {
                wait(left);
            } catch (InterruptedException e) {
                continue;
            }
        }
    }

    @Override
    public ScheduledFuture<?> schedule(Runnable command, long delay, TimeUnit unit) {
        return add(new Task<>(Executors.callable(command, null), unit.toMillis(delay), 0));
    }

    @Override
    public <V> ScheduledFuture<V> schedule(Callable<V> callable, long delay, TimeUnit unit) {
        return add(new Task<>(callable, unit.toMillis(delay), 0));
    }

    @Override
    public ScheduledFuture<?> scheduleAtFixedRate(Runnable command, long initialDelay, long period, TimeUnit unit) {
        return add(new Task<>(Executors.callable(command, null), unit.toMillis(initialDelay), Math.max(1, unit.toMillis(period))));
    }

    @Override
    public ScheduledFuture<?> scheduleWithFixedDelay(Runnable command, long initialDelay, long delay, TimeUnit unit) {
        return add(new Task<>(Executors.callable(command, null), unit.toMillis(initialDelay), -Math.max(1, unit.toMillis(delay))));
    }

    @Override
    public void execute(Runnable command) {
        schedule(command, 0, TimeUnit.MILLISECONDS);
    }

    @Override
    public <T> Future<T> submit(Callable<T> task) {
        return schedule(task, 0, TimeUnit.MILLISECONDS);
    }

    @Override
    public synchronized void shutdown() {
        shutdown = true;
        queue.removeIf(task -> task.period != 0);
        notifyAll();
    }

    @Override
    public synchronized List<Runnable> shutdownNow() {
        List<Runnable> waiting = new ArrayList<>(queue);
        queue.clear();
        shutdown();
        for (Thread worker : workers) {
            worker.interrupt();
        }
        return waiting;
    }

    @Override
    public boolean isShutdown() {
        return shutdown;
    }

    @Override
    public boolean isTerminated() {
        return shutdown && workers.isEmpty();
    }

    @Override
    public synchronized boolean awaitTermination(long timeout, TimeUnit unit) throws InterruptedException {
        long deadline = System.currentTimeMillis() + unit.toMillis(timeout);
        while (!isTerminated()) {
            long left = deadline - System.currentTimeMillis();
            if (left <= 0) {
                return false;
            }
            wait(left);
        }
        return true;
    }
}
