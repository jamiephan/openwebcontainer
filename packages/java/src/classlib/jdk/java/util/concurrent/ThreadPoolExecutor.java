package java.util.concurrent;

import java.util.ArrayList;
import java.util.List;

/** Threads take turns on one processor, so a pool limits how many tasks are under way, not how many run at once. */
public class ThreadPoolExecutor extends AbstractExecutorService {
    private final int core;
    private final int maximum;
    private final long keepAliveMillis;
    private final BlockingQueue<Runnable> queue;
    private final ThreadFactory factory;
    private final List<Thread> workers = new ArrayList<>();
    private int idle;
    private long completed;
    private boolean shutdown;

    public ThreadPoolExecutor(int core, int maximum, long keepAlive, TimeUnit unit, BlockingQueue<Runnable> queue) {
        this(core, maximum, keepAlive, unit, queue, Executors.defaultThreadFactory());
    }

    public ThreadPoolExecutor(int core, int maximum, long keepAlive, TimeUnit unit, BlockingQueue<Runnable> queue,
            ThreadFactory factory) {
        if (core < 0 || maximum <= 0 || maximum < core) {
            throw new IllegalArgumentException();
        }
        this.core = core;
        this.maximum = maximum;
        this.keepAliveMillis = unit.toMillis(keepAlive);
        this.queue = queue;
        this.factory = factory;
    }

    @Override
    public synchronized void execute(Runnable task) {
        if (task == null) {
            throw new NullPointerException();
        }
        if (shutdown) {
            throw new RejectedExecutionException("Task " + task + " rejected from " + this);
        }
        if (workers.size() < core || idle <= queue.size() && workers.size() < maximum && isDirect()) {
            startWorker(task);
        } else if (queue.offer(task)) {
            if (workers.isEmpty()) {
                startWorker(null);
            }
            notify();
        } else if (workers.size() < maximum) {
            startWorker(task);
        } else {
            throw new RejectedExecutionException("Task " + task + " rejected from " + this);
        }
    }

    /** Whether tasks prefer a new thread to the queue, as with SynchronousQueue in a cached pool. */
    private boolean isDirect() {
        return core == 0 && maximum == Integer.MAX_VALUE;
    }

    private void startWorker(Runnable first) {
        Thread thread = factory.newThread(() -> work(first));
        workers.add(thread);
        thread.start();
    }

    private void work(Runnable first) {
        try {
            for (Runnable task = first != null ? first : take(); task != null; task = take()) {
                try {
                    beforeExecute(Thread.currentThread(), task);
                    Throwable thrown = null;
                    try {
                        task.run();
                    } catch (Throwable e) {
                        thrown = e;
                        throw e;
                    } finally {
                        completed++;
                        afterExecute(task, thrown);
                    }
                } catch (RuntimeException | Error e) {
                    Thread thread = Thread.currentThread();
                    thread.getUncaughtExceptionHandler().uncaughtException(thread, e);
                }
            }
        } finally {
            synchronized (this) {
                workers.remove(Thread.currentThread());
                notifyAll();
            }
            if (isTerminated()) {
                terminated();
            }
        }
    }

    /** The next task, or null when this thread should end. */
    private synchronized Runnable take() {
        long deadline = System.currentTimeMillis() + keepAliveMillis;
        while (true) {
            Runnable task = queue.poll();
            if (task != null || shutdown) {
                return task;
            }
            long left = workers.size() > core ? deadline - System.currentTimeMillis() : 0;
            if (workers.size() > core && left <= 0) {
                return null;
            }
            idle++;
            try {
                wait(left);
            } catch (InterruptedException e) {
                continue;
            } finally {
                idle--;
            }
        }
    }

    protected void beforeExecute(Thread thread, Runnable task) {
    }

    protected void afterExecute(Runnable task, Throwable thrown) {
    }

    protected void terminated() {
    }

    @Override
    public synchronized void shutdown() {
        shutdown = true;
        notifyAll();
    }

    @Override
    public synchronized List<Runnable> shutdownNow() {
        List<Runnable> waiting = new ArrayList<>();
        for (Runnable task = queue.poll(); task != null; task = queue.poll()) {
            waiting.add(task);
        }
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
        return shutdown && workers.isEmpty() && queue.isEmpty();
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

    public int getPoolSize() {
        return workers.size();
    }

    public int getCorePoolSize() {
        return core;
    }

    public int getMaximumPoolSize() {
        return maximum;
    }

    public int getActiveCount() {
        return workers.size() - idle;
    }

    public long getCompletedTaskCount() {
        return completed;
    }

    public BlockingQueue<Runnable> getQueue() {
        return queue;
    }
}
