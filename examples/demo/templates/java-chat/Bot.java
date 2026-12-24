import java.time.Duration;
import java.util.concurrent.TimeUnit;

/** Answers messages that start with `/`. It reads the room like any other visitor. */
record Bot(Room room) implements Runnable {
    @Override
    public void run() {
        var started = System.nanoTime();
        var inbox = room.join();
        room.say("bot: Hello! Try /time, /roll or /who.");
        try {
            while (true) {
                var message = inbox.take();
                var text = message.substring(message.indexOf(':') + 1).strip();
                if (message.startsWith("bot:") || !text.startsWith("/")) continue;
                TimeUnit.MILLISECONDS.sleep(400);
                room.say("bot: " + switch (text) {
                    case "/time" -> "Up for " + Duration.ofNanos(System.nanoTime() - started).toSeconds() + " seconds.";
                    case "/roll" -> "You rolled a " + (1 + (int) (Math.random() * 6)) + ".";
                    case "/who" -> (room.visitors() - 1) + " connected. Open the preview in another tab to add one.";
                    default -> "I don't know " + text + ".";
                });
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
