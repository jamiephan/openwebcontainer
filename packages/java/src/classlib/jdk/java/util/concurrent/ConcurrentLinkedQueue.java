package java.util.concurrent;

import java.util.AbstractQueue;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Iterator;

/** Threads only switch where they wait, so a plain queue is safe. Iterators work on a snapshot. */
public class ConcurrentLinkedQueue<E> extends AbstractQueue<E> {
    private final ArrayDeque<E> items = new ArrayDeque<>();

    public ConcurrentLinkedQueue() {
    }

    public ConcurrentLinkedQueue(Collection<? extends E> elements) {
        addAll(elements);
    }

    @Override
    public boolean offer(E e) {
        return items.offer(e);
    }

    @Override
    public E poll() {
        return items.poll();
    }

    @Override
    public E peek() {
        return items.peek();
    }

    @Override
    public boolean remove(Object o) {
        return items.remove(o);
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
