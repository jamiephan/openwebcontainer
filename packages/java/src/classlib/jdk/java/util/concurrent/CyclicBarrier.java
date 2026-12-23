package java.util.concurrent;

public class CyclicBarrier {
    private final int parties;
    private final Runnable action;
    private int waiting;
    private Generation generation = new Generation();

    private static final class Generation {
        boolean passed;
        boolean broken;
    }

    public CyclicBarrier(int parties) {
        this(parties, null);
    }

    public CyclicBarrier(int parties, Runnable action) {
        if (parties <= 0) {
            throw new IllegalArgumentException();
        }
        this.parties = parties;
        this.action = action;
    }

    public synchronized int await() throws InterruptedException, BrokenBarrierException {
        Generation current = generation;
        if (current.broken) {
            throw new BrokenBarrierException();
        }
        int index = parties - ++waiting;
        if (index == 0) {
            if (action != null) {
                action.run();
            }
            current.passed = true;
            next();
            return 0;
        }
        while (!current.passed && !current.broken) {
            try {
                wait();
            } catch (InterruptedException e) {
                current.broken = true;
                notifyAll();
                throw e;
            }
        }
        if (current.broken) {
            throw new BrokenBarrierException();
        }
        return index;
    }

    private void next() {
        generation = new Generation();
        waiting = 0;
        notifyAll();
    }

    public synchronized void reset() {
        generation.broken = true;
        next();
    }

    public boolean isBroken() {
        return generation.broken;
    }

    public int getParties() {
        return parties;
    }

    public int getNumberWaiting() {
        return waiting;
    }
}
