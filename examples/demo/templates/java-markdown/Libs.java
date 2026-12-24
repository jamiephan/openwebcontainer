import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse.BodyHandlers;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Map;

/** Downloads the libraries from Maven Central into lib/. Run it with `java Libs.java`. */
class Libs {
    /** Path in the repository, and the SHA-256 that is published next to the file. */
    static final Map<String, String> JARS = Map.of(
        "org/commonmark/commonmark/0.33.0/commonmark-0.33.0.jar",
        "9f92ba931b9318d091f3491291858eb61b518b0b554cb79520cf645d55c3b533",
        "org/commonmark/commonmark-ext-gfm-tables/0.33.0/commonmark-ext-gfm-tables-0.33.0.jar",
        "0c7d4dd4a65e76526f5ab6f8a5ad5c6148f8bd4d9b48b021ea4529088070cb19",
        "com/samskivert/jmustache/1.17/jmustache-1.17.jar",
        "125fd0801c87a0a7c06e95cc46d3730b9b4fc75be3ff181b72f472beb265f767");

    public static void main(String[] args) throws Exception {
        var http = HttpClient.newHttpClient();
        var dir = Files.createDirectories(Path.of("lib"));
        for (var jar : JARS.entrySet()) {
            var file = dir.resolve(jar.getKey().replaceAll(".*/", ""));
            if (Files.exists(file)) continue;
            var uri = URI.create("https://repo1.maven.org/maven2/" + jar.getKey());
            var response = http.send(HttpRequest.newBuilder(uri).build(), BodyHandlers.ofByteArray());
            if (response.statusCode() != 200) throw new IOException(uri + ": HTTP " + response.statusCode());
            var sha256 = MessageDigest.getInstance("SHA-256").digest(response.body());
            if (!HexFormat.of().formatHex(sha256).equals(jar.getValue())) throw new IOException(uri + ": wrong checksum");
            Files.write(file, response.body());
            System.out.println("Downloaded " + file);
        }
    }
}
