package com.sun.net.httpserver;

import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Header names are kept as `Content-type`: a capital, then lower case. */
public class Headers implements Map<String, List<String>> {
    private final Map<String, List<String>> map = new LinkedHashMap<>();

    public Headers() {
    }

    public Headers(Map<String, List<String>> headers) {
        putAll(headers);
    }

    public static Headers of(String... namesAndValues) {
        Headers headers = new Headers();
        for (int i = 0; i + 1 < namesAndValues.length; i += 2) {
            headers.add(namesAndValues[i], namesAndValues[i + 1]);
        }
        return headers;
    }

    private static String normalize(Object key) {
        String name = (String) key;
        if (name.isEmpty()) {
            return name;
        }
        return name.substring(0, 1).toUpperCase() + name.substring(1).toLowerCase();
    }

    private static String check(String value) {
        if (value != null && (value.indexOf('\n') >= 0 || value.indexOf('\r') >= 0)) {
            throw new IllegalArgumentException("Illegal CR or LF in header value");
        }
        return value;
    }

    public String getFirst(String name) {
        List<String> values = get(name);
        return values == null || values.isEmpty() ? null : values.get(0);
    }

    public void add(String name, String value) {
        map.computeIfAbsent(normalize(name), key -> new ArrayList<>()).add(check(value));
    }

    public void set(String name, String value) {
        List<String> values = new ArrayList<>();
        values.add(check(value));
        map.put(normalize(name), values);
    }

    @Override
    public int size() {
        return map.size();
    }

    @Override
    public boolean isEmpty() {
        return map.isEmpty();
    }

    @Override
    public boolean containsKey(Object key) {
        return key != null && map.containsKey(normalize(key));
    }

    @Override
    public boolean containsValue(Object value) {
        return map.containsValue(value);
    }

    @Override
    public List<String> get(Object key) {
        return map.get(normalize(key));
    }

    @Override
    public List<String> put(String key, List<String> value) {
        value.forEach(Headers::check);
        return map.put(normalize(key), value);
    }

    @Override
    public List<String> remove(Object key) {
        return map.remove(normalize(key));
    }

    @Override
    public void putAll(Map<? extends String, ? extends List<String>> headers) {
        headers.forEach(this::put);
    }

    @Override
    public void clear() {
        map.clear();
    }

    @Override
    public Set<String> keySet() {
        return map.keySet();
    }

    @Override
    public Collection<List<String>> values() {
        return map.values();
    }

    @Override
    public Set<Map.Entry<String, List<String>>> entrySet() {
        return map.entrySet();
    }

    @Override
    public boolean equals(Object o) {
        return map.equals(o);
    }

    @Override
    public int hashCode() {
        return map.hashCode();
    }

    @Override
    public String toString() {
        return "Headers { " + map + " }";
    }
}
