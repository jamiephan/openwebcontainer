import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;

/** Hands every message to every visitor. Each has a queue, so a slow one does not hold up the others. */
class Room {
    private static final int HISTORY = 20;

    private final Set<BlockingQueue<String>> inboxes = new HashSet<>();
    private final Deque<String> history = new ArrayDeque<>();

    synchronized BlockingQueue<String> join() {
        var inbox = new LinkedBlockingQueue<>(history);
        inboxes.add(inbox);
        return inbox;
    }

    synchronized void leave(BlockingQueue<String> inbox) {
        inboxes.remove(inbox);
    }

    synchronized int visitors() {
        return inboxes.size();
    }

    synchronized void say(String message) {
        history.add(message);
        if (history.size() > HISTORY) history.remove();
        inboxes.forEach(inbox -> inbox.add(message));
    }
}
