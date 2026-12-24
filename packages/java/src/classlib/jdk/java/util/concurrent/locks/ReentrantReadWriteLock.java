package java.util.concurrent.locks;

/** Readers exclude each other too: they could only overlap where one of them waits. */
public class ReentrantReadWriteLock implements ReadWriteLock {
    private final ReentrantLock lock = new ReentrantLock();

    public ReentrantReadWriteLock() {
    }

    public ReentrantReadWriteLock(boolean fair) {
    }

    @Override
    public Lock readLock() {
        return lock;
    }

    @Override
    public Lock writeLock() {
        return lock;
    }
}
