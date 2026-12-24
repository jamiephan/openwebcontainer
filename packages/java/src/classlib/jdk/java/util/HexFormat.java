package java.util;

public final class HexFormat {
    private final String delimiter;
    private final boolean upperCase;

    private HexFormat(String delimiter, boolean upperCase) {
        this.delimiter = delimiter;
        this.upperCase = upperCase;
    }

    public static HexFormat of() {
        return new HexFormat("", false);
    }

    public static HexFormat ofDelimiter(String delimiter) {
        return new HexFormat(delimiter, false);
    }

    public HexFormat withUpperCase() {
        return new HexFormat(delimiter, true);
    }

    public HexFormat withLowerCase() {
        return new HexFormat(delimiter, false);
    }

    public String formatHex(byte[] bytes) {
        String digits = upperCase ? "0123456789ABCDEF" : "0123456789abcdef";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < bytes.length; i++) {
            if (i > 0) {
                sb.append(delimiter);
            }
            sb.append(digits.charAt(bytes[i] >> 4 & 15)).append(digits.charAt(bytes[i] & 15));
        }
        return sb.toString();
    }

    public byte[] parseHex(CharSequence text) {
        String s = text.toString();
        int step = 2 + delimiter.length();
        if (s.isEmpty()) {
            return new byte[0];
        }
        if ((s.length() + delimiter.length()) % step != 0) {
            throw new IllegalArgumentException("string is incorrect length: " + s.length());
        }
        byte[] result = new byte[(s.length() + delimiter.length()) / step];
        for (int i = 0; i < result.length; i++) {
            int at = i * step;
            int high = Character.digit(s.charAt(at), 16);
            int low = Character.digit(s.charAt(at + 1), 16);
            if (high < 0 || low < 0 || i > 0 && !s.startsWith(delimiter, at - delimiter.length())) {
                throw new IllegalArgumentException("not a hexadecimal string: " + s);
            }
            result[i] = (byte) (high << 4 | low);
        }
        return result;
    }

    public static int fromHexDigits(CharSequence string) {
        return fromHexDigits(string, 0, string.length());
    }

    public static int fromHexDigits(CharSequence string, int from, int to) {
        if (to - from > 8) {
            throw new IllegalArgumentException("string is too long: " + (to - from));
        }
        int value = 0;
        for (int i = from; i < to; i++) {
            int digit = Character.digit(string.charAt(i), 16);
            if (digit < 0) {
                throw new NumberFormatException("not a hexadecimal digit: \"" + string.charAt(i) + "\"");
            }
            value = value << 4 | digit;
        }
        return value;
    }
}
