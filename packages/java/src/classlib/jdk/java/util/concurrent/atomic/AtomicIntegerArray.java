package java.util.concurrent.atomic;

import java.util.Arrays;
import java.util.function.IntBinaryOperator;
import java.util.function.IntUnaryOperator;

/** Threads only switch when one waits, so plain array accesses are atomic. */
public class AtomicIntegerArray implements java.io.Serializable {
    private final int[] array;

    public AtomicIntegerArray(int length) {
        array = new int[length];
    }

    public AtomicIntegerArray(int[] array) {
        this.array = array.clone();
    }

    public final int length() {
        return array.length;
    }

    public final int get(int i) {
        return array[i];
    }

    public final void set(int i, int value) {
        array[i] = value;
    }

    public final void lazySet(int i, int value) {
        array[i] = value;
    }

    public final int getAndSet(int i, int value) {
        int old = array[i];
        array[i] = value;
        return old;
    }

    public final boolean compareAndSet(int i, int expected, int value) {
        if (array[i] != expected) {
            return false;
        }
        array[i] = value;
        return true;
    }

    public final int getAndIncrement(int i) {
        return array[i]++;
    }

    public final int getAndDecrement(int i) {
        return array[i]--;
    }

    public final int getAndAdd(int i, int delta) {
        return getAndSet(i, array[i] + delta);
    }

    public final int incrementAndGet(int i) {
        return ++array[i];
    }

    public final int decrementAndGet(int i) {
        return --array[i];
    }

    public final int addAndGet(int i, int delta) {
        return array[i] += delta;
    }

    public final int getAndUpdate(int i, IntUnaryOperator update) {
        while (true) {
            int old = array[i];
            if (compareAndSet(i, old, update.applyAsInt(old))) {
                return old;
            }
        }
    }

    public final int updateAndGet(int i, IntUnaryOperator update) {
        while (true) {
            int old = array[i];
            int value = update.applyAsInt(old);
            if (compareAndSet(i, old, value)) {
                return value;
            }
        }
    }

    public final int getAndAccumulate(int i, int x, IntBinaryOperator accumulator) {
        return getAndUpdate(i, old -> accumulator.applyAsInt(old, x));
    }

    public final int accumulateAndGet(int i, int x, IntBinaryOperator accumulator) {
        return updateAndGet(i, old -> accumulator.applyAsInt(old, x));
    }

    @Override
    public String toString() {
        return Arrays.toString(array);
    }
}
