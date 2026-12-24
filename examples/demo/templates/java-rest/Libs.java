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
        "org/json/json/20261213/json-20261213.jar",
        "a7c05b8479650a14f0cd84efc117682b942d911306960c078f4c4d2cfec31a5c");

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
