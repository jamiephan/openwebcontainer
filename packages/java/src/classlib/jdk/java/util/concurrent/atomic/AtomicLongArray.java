package java.util.concurrent.atomic;

import java.util.Arrays;
import java.util.function.LongBinaryOperator;
import java.util.function.LongUnaryOperator;

/** Threads only switch when one waits, so plain array accesses are atomic. */
public class AtomicLongArray implements java.io.Serializable {
    private final long[] array;

    public AtomicLongArray(int length) {
        array = new long[length];
    }

    public AtomicLongArray(long[] array) {
        this.array = array.clone();
    }

    public final int length() {
        return array.length;
    }

    public final long get(int i) {
        return array[i];
    }

    public final void set(int i, long value) {
        array[i] = value;
    }

    public final void lazySet(int i, long value) {
        array[i] = value;
    }

    public final long getAndSet(int i, long value) {
        long old = array[i];
        array[i] = value;
        return old;
    }

    public final boolean compareAndSet(int i, long expected, long value) {
        if (array[i] != expected) {
            return false;
        }
        array[i] = value;
        return true;
    }

    public final long getAndIncrement(int i) {
        return array[i]++;
    }

    public final long getAndDecrement(int i) {
        return array[i]--;
    }

    public final long getAndAdd(int i, long delta) {
        return getAndSet(i, array[i] + delta);
    }

    public final long incrementAndGet(int i) {
        return ++array[i];
    }

    public final long decrementAndGet(int i) {
        return --array[i];
    }

    public final long addAndGet(int i, long delta) {
        return array[i] += delta;
    }

    public final long getAndUpdate(int i, LongUnaryOperator update) {
        while (true) {
            long old = array[i];
            if (compareAndSet(i, old, update.applyAsLong(old))) {
                return old;
            }
        }
    }

    public final long updateAndGet(int i, LongUnaryOperator update) {
        while (true) {
            long old = array[i];
            long value = update.applyAsLong(old);
            if (compareAndSet(i, old, value)) {
                return value;
            }
        }
    }

    public final long getAndAccumulate(int i, long x, LongBinaryOperator accumulator) {
        return getAndUpdate(i, old -> accumulator.applyAsLong(old, x));
    }

    public final long accumulateAndGet(int i, long x, LongBinaryOperator accumulator) {
        return updateAndGet(i, old -> accumulator.applyAsLong(old, x));
    }

    @Override
    public String toString() {
        return Arrays.toString(array);
    }
}
