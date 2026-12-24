package java.util;

public final class StringJoiner {
    private final String delimiter;
    private final String prefix;
    private final String suffix;
    private StringBuilder value;
    private String emptyValue;

    public StringJoiner(CharSequence delimiter) {
        this(delimiter, "", "");
    }

    public StringJoiner(CharSequence delimiter, CharSequence prefix, CharSequence suffix) {
        this.delimiter = delimiter.toString();
        this.prefix = prefix.toString();
        this.suffix = suffix.toString();
    }

    public StringJoiner setEmptyValue(CharSequence emptyValue) {
        this.emptyValue = emptyValue.toString();
        return this;
    }

    public StringJoiner add(CharSequence element) {
        next().append(String.valueOf(element));
        return this;
    }

    public StringJoiner merge(StringJoiner other) {
        if (other.value != null) {
            String content = other.value.toString();
            next().append(content);
        }
        return this;
    }

    private StringBuilder next() {
        if (value == null) {
            value = new StringBuilder();
        } else {
            value.append(delimiter);
        }
        return value;
    }

    public int length() {
        return toString().length();
    }

    @Override
    public String toString() {
        if (value == null) {
            return emptyValue != null ? emptyValue : prefix + suffix;
        }
        return prefix + value + suffix;
    }
}
