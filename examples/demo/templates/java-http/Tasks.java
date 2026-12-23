import java.util.ArrayList;
import java.util.List;

record Task(int id, String title, boolean done) {}

/** The tasks, in memory. Requests are handled on several threads, hence `synchronized`. */
class Tasks {
    private final List<Task> tasks = new ArrayList<>();

    synchronized void add(String title) {
        tasks.add(new Task(tasks.size() + 1, title, false));
    }

    synchronized void toggle(int id) {
        tasks.replaceAll(t -> t.id() == id ? new Task(id, t.title(), !t.done()) : t);
    }

    synchronized List<Task> all() {
        return List.copyOf(tasks);
    }
}
