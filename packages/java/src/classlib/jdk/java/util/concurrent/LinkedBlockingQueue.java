package java.util.concurrent;

import java.util.AbstractQueue;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Iterator;

public class LinkedBlockingQueue<E> extends AbstractQueue<E> implements BlockingQueue<E> {
    private final ArrayDeque<E> items = new ArrayDeque<>();
    private final int capacity;

    public LinkedBlockingQueue() {
        this(Integer.MAX_VALUE);
    }

    public LinkedBlockingQueue(int capacity) {
        if (capacity <= 0) {
            throw new IllegalArgumentException();
        }
        this.capacity = capacity;
    }

    public LinkedBlockingQueue(Collection<? extends E> elements) {
        this();
        addAll(elements);
    }

    @Override
    public synchronized boolean offer(E e) {
        if (items.size() >= capacity) {
            return false;
        }
        items.add(e);
        notifyAll();
        return true;
    }

    @Override
    public synchronized boolean offer(E e, long timeout, TimeUnit unit) throws InterruptedException {
        long deadline = System.currentTimeMillis() + unit.toMillis(timeout);
        while (!offer(e)) {
            long left = deadline - System.currentTimeMillis();
            if (left <= 0) {
                return false;
            }
            wait(left);
        }
        return true;
    }

    @Override
    public synchronized void put(E e) throws InterruptedException {
        while (!offer(e)) {
            wait();
        }
    }

    @Override
    public synchronized E poll() {
        E item = items.poll();
        if (item != null && capacity != Integer.MAX_VALUE) {
            notifyAll();
        }
        return item;
    }

    @Override
    public synchronized E poll(long timeout, TimeUnit unit) throws InterruptedException {
        long deadline = System.currentTimeMillis() + unit.toMillis(timeout);
        while (true) {
            E item = poll();
            long left = deadline - System.currentTimeMillis();
            if (item != null || left <= 0) {
                return item;
            }
            wait(left);
        }
    }

    @Override
    public synchronized E take() throws InterruptedException {
        while (true) {
            E item = poll();
            if (item != null) {
                return item;
            }
            wait();
        }
    }

    @Override
    public E peek() {
        return items.peek();
    }

    @Override
    public synchronized boolean remove(Object o) {
        boolean removed = items.remove(o);
        notifyAll();
        return removed;
    }

    @Override
    public int remainingCapacity() {
        return capacity - items.size();
    }

    @Override
    public int drainTo(Collection<? super E> target) {
        return drainTo(target, Integer.MAX_VALUE);
    }

    @Override
    public synchronized int drainTo(Collection<? super E> target, int max) {
        int count = 0;
        for (; count < max && !items.isEmpty(); count++) {
            target.add(items.poll());
        }
        notifyAll();
        return count;
    }

    @Override
    public Iterator<E> iterator() {
        return new ArrayList<>(items).iterator();
    }

    @Override
    public int size() {
        return items.size();
    }
}
