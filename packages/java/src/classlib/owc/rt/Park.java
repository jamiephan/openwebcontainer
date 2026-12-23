package owc.rt;

import org.teavm.interop.Async;
import org.teavm.interop.AsyncCallback;
import org.teavm.runtime.EventQueue;

/** Suspends the current thread, and only that one, until something in the container is ready. */
public final class Park {
    public static final int SOCKET = 1;
    public static final int PORT = 2;
    static final int STDIN = 3;
    /** Later than any other event: the event runs when the host finds the handle ready. */
    private static final long NEVER = 1L << 52;

    private Park() {
    }

    /** Wait for a handle, at most `timeout` ms unless that is 0. False if the time ran out. */
    @Async
    public static native boolean await(int kind, int handle, int timeout);

    private static void await(int kind, int handle, int timeout, AsyncCallback<Boolean> callback) {
        int[] id = new int[1];
        id[0] = EventQueue.offer(() -> callback.complete(Host.woken(id[0])), NEVER);
        Host.park(id[0], kind, handle, timeout);
    }
}
