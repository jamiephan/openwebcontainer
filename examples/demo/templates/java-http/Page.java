import java.util.List;
import java.util.stream.Collectors;

class Page {
    static String render(List<Task> tasks) {
        var items = tasks.stream().map(Page::item).collect(Collectors.joining());
        var open = tasks.stream().filter(t -> !t.done()).count();
        return """
            <!doctype html>
            <html lang="en">
            <head>
              <meta charset="utf-8">
              <meta name="viewport" content="width=device-width, initial-scale=1">
              <title>Tasks</title>
              <link rel="stylesheet" href="style.css">
            </head>
            <body>
              <main>
                <h1>Hello from Java</h1>
                <p class="lead">%d of %d tasks to do, served by <code>com.sun.net.httpserver</code>.</p>
                <form method="post" action="tasks">
                  <input name="title" placeholder="What needs doing?" maxlength="80" required autofocus>
                  <button>Add</button>
                </form>
                <ul>%s</ul>
              </main>
            </body>
            </html>
            """.formatted(open, tasks.size(), items);
    }

    static String item(Task task) {
        return """
            <li><form method="post" action="tasks">
              <button name="toggle" value="%d" class="%s">%s</button>
            </form></li>
            """.formatted(task.id(), task.done() ? "done" : "open", escape(task.title()));
    }

    static String escape(String text) {
        return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }
}
