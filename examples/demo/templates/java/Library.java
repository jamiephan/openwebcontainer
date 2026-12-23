import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.stream.Collectors;

enum Genre {
    FICTION, SCIENCE;

    String label() {
        return switch (this) {
            case FICTION -> "Fiction";
            case SCIENCE -> "Popular science";
        };
    }
}

record Book(String title, String author, int year, Genre genre) {
    String toCsv() {
        return "%s,%s,%d".formatted(title, author, year);
    }
}

record Library(List<Book> books) {
    Map<Genre, List<Book>> byGenre() {
        return books.stream().collect(Collectors.groupingBy(Book::genre, TreeMap::new, Collectors.toList()));
    }
}
