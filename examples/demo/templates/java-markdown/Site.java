import com.samskivert.mustache.Mustache;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.commonmark.ext.gfm.tables.TablesExtension;
import org.commonmark.parser.Parser;
import org.commonmark.renderer.html.HtmlRenderer;

/** Turns Markdown into pages: commonmark-java for the text, JMustache for the layout. */
class Site {
    private final Path content;
    private final Path template;
    private final Parser parser;
    private final HtmlRenderer renderer;

    Site(Path content, Path template) {
        this.content = content;
        this.template = template;
        var extensions = List.of(TablesExtension.create());
        parser = Parser.builder().extensions(extensions).build();
        renderer = HtmlRenderer.builder().extensions(extensions).build();
    }

    Optional<String> render(String name) throws IOException {
        var file = content.resolve(name + ".md");
        if (!name.matches("[\\w-]+") || !Files.exists(file)) return Optional.empty();
        var markdown = Files.readString(file);
        var page = Map.of(
            "title", title(markdown),
            "body", renderer.render(parser.parse(markdown)),
            "java", System.getProperty("java.version"),
            "links", links(name));
        return Optional.of(Mustache.compiler().compile(Files.readString(template)).execute(page));
    }

    /** One link per file in content/, the home page first. */
    private List<Map<String, Object>> links(String current) throws IOException {
        try (var files = Files.list(content)) {
            var names = files.map(f -> f.getFileName().toString())
                .filter(f -> f.endsWith(".md"))
                .map(f -> f.substring(0, f.length() - 3))
                .sorted((a, b) -> a.equals("index") ? -1 : b.equals("index") ? 1 : a.compareTo(b))
                .toList();
            var links = new ArrayList<Map<String, Object>>();
            for (var name : names) {
                links.add(Map.of(
                    "href", name.equals("index") ? "./" : name,
                    "title", title(Files.readString(content.resolve(name + ".md"))),
                    "current", name.equals(current)));
            }
            return links;
        }
    }

    /** The first heading. */
    private static String title(String markdown) {
        return markdown.lines().filter(l -> l.startsWith("# ")).map(l -> l.substring(2)).findFirst().orElse("Untitled");
    }
}
