package java.util.concurrent;

public class Semaphore {
    private int permits;

    public Semaphore(int permits) {
        this.permits = permits;
    }

    public Semaphore(int permits, boolean fair) {
        this(permits);
    }

    public void acquire() throws InterruptedException {
        acquire(1);
    }

    public synchronized void acquire(int count) throws InterruptedException {
        while (permits < count) {
            wait();
        }
        permits -= count;
    }

    public boolean tryAcquire() {
        return tryAcquire(1);
    }

    public synchronized boolean tryAcquire(int count) {
        if (permits < count) {
            return false;
        }
        permits -= count;
        return true;
    }

    public synchronized boolean tryAcquire(long timeout, TimeUnit unit) throws InterruptedException {
        long deadline = System.currentTimeMillis() + unit.toMillis(timeout);
        while (permits < 1) {
            long left = deadline - System.currentTimeMillis();
            if (left <= 0) {
                return false;
            }
            wait(left);
        }
        permits--;
        return true;
    }

    public void release() {
        release(1);
    }

    public synchronized void release(int count) {
        permits += count;
        notifyAll();
    }

    public int availablePermits() {
        return permits;
    }
}
