package java.net.http;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalLong;
import java.util.TreeMap;
import java.util.function.BiPredicate;

public final class HttpHeaders {
    private final Map<String, List<String>> map = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);

    HttpHeaders(Map<String, List<String>> headers) {
        map.putAll(headers);
    }

    public static HttpHeaders of(Map<String, List<String>> headers, BiPredicate<String, String> filter) {
        Map<String, List<String>> kept = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
        headers.forEach((name, values) -> values.stream().filter(value -> filter.test(name, value))
                .forEach(value -> kept.computeIfAbsent(name, key -> new ArrayList<>()).add(value)));
        return new HttpHeaders(kept);
    }

    public Optional<String> firstValue(String name) {
        List<String> values = allValues(name);
        return values.isEmpty() ? Optional.empty() : Optional.of(values.get(0));
    }

    public OptionalLong firstValueAsLong(String name) {
        Optional<String> value = firstValue(name);
        return value.isPresent() ? OptionalLong.of(Long.parseLong(value.get())) : OptionalLong.empty();
    }

    public List<String> allValues(String name) {
        List<String> values = map.get(name);
        return values == null ? List.of() : values;
    }

    public Map<String, List<String>> map() {
        return map;
    }

    @Override
    public String toString() {
        return "java.net.http.HttpHeaders { " + map + " }";
    }
}
