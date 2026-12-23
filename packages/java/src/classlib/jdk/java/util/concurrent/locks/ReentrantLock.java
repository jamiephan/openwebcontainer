package java.util.concurrent.locks;

import java.util.concurrent.TimeUnit;

public class ReentrantLock implements Lock {
    private Thread owner;
    private int holds;

    public ReentrantLock() {
    }

    public ReentrantLock(boolean fair) {
    }

    @Override
    public synchronized void lock() {
        while (!tryLock()) {
            try {
                wait();
            } catch (InterruptedException e) {
                continue;
            }
        }
    }

    @Override
    public synchronized void lockInterruptibly() throws InterruptedException {
        while (!tryLock()) {
            wait();
        }
    }

    @Override
    public synchronized boolean tryLock() {
        Thread current = Thread.currentThread();
        if (owner != null && owner != current) {
            return false;
        }
        owner = current;
        holds++;
        return true;
    }

    @Override
    public synchronized boolean tryLock(long time, TimeUnit unit) throws InterruptedException {
        long deadline = System.currentTimeMillis() + unit.toMillis(time);
        while (!tryLock()) {
            long left = deadline - System.currentTimeMillis();
            if (left <= 0) {
                return false;
            }
            wait(left);
        }
        return true;
    }

    @Override
    public synchronized void unlock() {
        checkOwner();
        if (--holds == 0) {
            owner = null;
            notify();
        }
    }

    private void checkOwner() {
        if (owner != Thread.currentThread()) {
            throw new IllegalMonitorStateException();
        }
    }

    public boolean isLocked() {
        return owner != null;
    }

    public boolean isHeldByCurrentThread() {
        return owner == Thread.currentThread();
    }

    public int getHoldCount() {
        return isHeldByCurrentThread() ? holds : 0;
    }

    @Override
    public Condition newCondition() {
        return new Waiters();
    }

    private final class Waiters implements Condition {
        @Override
        public void await() throws InterruptedException {
            await(0);
        }

        @Override
        public boolean await(long time, TimeUnit unit) throws InterruptedException {
            long millis = unit.toMillis(time);
            long deadline = System.currentTimeMillis() + millis;
            if (millis > 0) {
                await(millis);
            }
            return System.currentTimeMillis() < deadline;
        }

        private void await(long millis) throws InterruptedException {
            checkOwner();
            int saved = holds;
            holds = 1;
            try {
                // No other thread runs between the unlock and the wait.
                synchronized (this) {
                    unlock();
                    wait(millis);
                }
            } finally {
                lock();
                holds = saved;
            }
        }

        @Override
        public void signal() {
            checkOwner();
            synchronized (this) {
                notify();
            }
        }

        @Override
        public void signalAll() {
            checkOwner();
            synchronized (this) {
                notifyAll();
            }
        }
    }
}
