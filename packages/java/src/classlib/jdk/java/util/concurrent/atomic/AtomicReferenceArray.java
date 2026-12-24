package java.util.concurrent.atomic;

import java.util.Arrays;
import java.util.function.BinaryOperator;
import java.util.function.UnaryOperator;

/** Threads only switch when one waits, so plain array accesses are atomic. */
public class AtomicReferenceArray<E> implements java.io.Serializable {
    private final Object[] array;

    public AtomicReferenceArray(int length) {
        array = new Object[length];
    }

    public AtomicReferenceArray(E[] array) {
        this.array = Arrays.copyOf(array, array.length, Object[].class);
    }

    public final int length() {
        return array.length;
    }

    @SuppressWarnings("unchecked")
    public final E get(int i) {
        return (E) array[i];
    }

    public final void set(int i, E value) {
        array[i] = value;
    }

    public final void lazySet(int i, E value) {
        array[i] = value;
    }

    public final E getAndSet(int i, E value) {
        E old = get(i);
        array[i] = value;
        return old;
    }

    public final boolean compareAndSet(int i, E expected, E value) {
        if (array[i] != expected) {
            return false;
        }
        array[i] = value;
        return true;
    }

    public final E getAndUpdate(int i, UnaryOperator<E> update) {
        while (true) {
            E old = get(i);
            if (compareAndSet(i, old, update.apply(old))) {
                return old;
            }
        }
    }

    public final E updateAndGet(int i, UnaryOperator<E> update) {
        while (true) {
            E old = get(i);
            E value = update.apply(old);
            if (compareAndSet(i, old, value)) {
                return value;
            }
        }
    }

    public final E getAndAccumulate(int i, E x, BinaryOperator<E> accumulator) {
        return getAndUpdate(i, old -> accumulator.apply(old, x));
    }

    public final E accumulateAndGet(int i, E x, BinaryOperator<E> accumulator) {
        return updateAndGet(i, old -> accumulator.apply(old, x));
    }

    @Override
    public String toString() {
        return Arrays.toString(array);
    }
}
