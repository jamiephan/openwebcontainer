import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Optional;
import org.json.JSONArray;
import org.json.JSONObject;

/** Books in a JSON file. Requests are handled on several threads, hence `synchronized`. */
class BookStore {
    private final Path file;

    BookStore(Path file) {
        this.file = file;
    }

    synchronized JSONArray all() throws IOException {
        return new JSONArray(Files.readString(file));
    }

    synchronized Optional<JSONObject> get(int id) throws IOException {
        var books = all();
        var index = indexOf(books, id);
        return index < 0 ? Optional.empty() : Optional.of(books.getJSONObject(index));
    }

    synchronized JSONObject add(JSONObject input) throws IOException {
        var books = all();
        var id = 1;
        for (var i = 0; i < books.length(); i++) id = Math.max(id, books.getJSONObject(i).getInt("id") + 1);
        var book = new JSONObject()
            .put("id", id)
            .put("title", text(input, "title"))
            .put("author", text(input, "author"))
            .put("read", false);
        save(books.put(book));
        return book;
    }

    /** Change the fields that are in `input`. */
    synchronized Optional<JSONObject> update(int id, JSONObject input) throws IOException {
        var books = all();
        var index = indexOf(books, id);
        if (index < 0) return Optional.empty();
        var book = books.getJSONObject(index);
        if (input.has("title")) book.put("title", text(input, "title"));
        if (input.has("author")) book.put("author", text(input, "author"));
        if (input.has("read")) book.put("read", input.getBoolean("read"));
        save(books);
        return Optional.of(book);
    }

    synchronized Optional<JSONObject> remove(int id) throws IOException {
        var books = all();
        var index = indexOf(books, id);
        if (index < 0) return Optional.empty();
        var book = (JSONObject) books.remove(index);
        save(books);
        return Optional.of(book);
    }

    private static String text(JSONObject input, String field) {
        var value = input.getString(field).strip();
        if (value.isEmpty()) throw new IllegalArgumentException(field + " must not be empty");
        return value;
    }

    private static int indexOf(JSONArray books, int id) {
        for (var i = 0; i < books.length(); i++) {
            if (books.getJSONObject(i).getInt("id") == id) return i;
        }
        return -1;
    }

    private void save(JSONArray books) throws IOException {
        Files.writeString(file, books.toString(2) + "\n");
    }
}
