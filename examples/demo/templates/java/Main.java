import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Comparator;
import java.util.List;
import java.util.stream.Collectors;

// Edit this file, then run `java Main.java`.
public class Main {
    public static void main(String[] args) throws IOException {
        var library = new Library(List.of(
            new Book("Dune", "Frank Herbert", 1965, Genre.FICTION),
            new Book("Cosmos", "Carl Sagan", 1980, Genre.SCIENCE),
            new Book("Neuromancer", "William Gibson", 1984, Genre.FICTION),
            new Book("Longitude", "Dava Sobel", 1995, Genre.SCIENCE)));

        System.out.println("Hello from Java " + System.getProperty("java.version"));
        System.out.println();

        library.byGenre().forEach((genre, books) -> {
            System.out.println(genre.label());
            books.stream()
                .sorted(Comparator.comparingInt(Book::year))
                .forEach(b -> System.out.printf("  %d  %-12s %s%n", b.year(), b.title(), b.author()));
        });

        var csv = library.books().stream().map(Book::toCsv).collect(Collectors.joining("\n", "", "\n"));
        Files.writeString(Path.of("books.csv"), csv);
        System.out.println("\nSaved books.csv");
    }
}
