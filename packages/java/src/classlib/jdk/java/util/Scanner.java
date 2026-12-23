package java.util;

import java.io.Closeable;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.Reader;
import java.io.StringReader;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/** Tokens and lines. Numbers are read in Java's own syntax, whatever the locale. */
public final class Scanner implements Iterator<String>, Closeable {
    private final Reader in;
    private final StringBuilder buffer = new StringBuilder();
    private final char[] chunk = new char[4096];
    private Pattern delimiter = null;
    private int radix = 10;
    private boolean ended;
    private boolean closed;
    private IOException failure;
    /** Where the next token starts and ends, once found. */
    private int tokenStart;
    private int tokenEnd = -1;

    public Scanner(Readable source) {
        this.in = (Reader) source;
    }

    public Scanner(InputStream source) {
        this(source, StandardCharsets.UTF_8);
    }

    public Scanner(InputStream source, String charset) {
        this(source, Charset.forName(charset));
    }

    public Scanner(InputStream source, Charset charset) {
        this.in = new InputStreamReader(source, charset);
    }

    public Scanner(File source) throws FileNotFoundException {
        this(new FileInputStream(source));
    }

    public Scanner(Path source) throws IOException {
        this(Files.newInputStream(source));
    }

    public Scanner(String source) {
        this.in = new StringReader(source);
    }

    /** Read more input. False at its end. */
    private boolean fill() {
        if (ended) {
            return false;
        }
        try {
            int n = in.read(chunk, 0, chunk.length);
            if (n > 0) {
                buffer.append(chunk, 0, n);
                return true;
            }
        } catch (IOException e) {
            failure = e;
        }
        ended = true;
        return false;
    }

    private void ensureOpen() {
        if (closed) {
            throw new IllegalStateException("Scanner closed");
        }
    }

    private void consume(int count) {
        buffer.delete(0, count);
        tokenEnd = -1;
    }

    /** Find the next token, reading as little as possible: a terminal has no more to give. */
    private boolean findToken() {
        ensureOpen();
        if (tokenEnd >= 0) {
            return true;
        }
        return delimiter == null ? findWord() : findDelimited();
    }

    private boolean findWord() {
        int start = 0;
        while (true) {
            while (start < buffer.length() && Character.isWhitespace(buffer.charAt(start))) {
                start++;
            }
            if (start < buffer.length()) {
                break;
            }
            if (!fill()) {
                return false;
            }
        }
        int end = start;
        while (true) {
            while (end < buffer.length() && !Character.isWhitespace(buffer.charAt(end))) {
                end++;
            }
            if (end < buffer.length() || !fill()) {
                break;
            }
        }
        tokenStart = start;
        tokenEnd = end;
        return true;
    }

    private boolean findDelimited() {
        while (true) {
            Matcher matcher = delimiter.matcher(buffer);
            int start = 0;
            if (matcher.lookingAt()) {
                start = matcher.end();
                if (start == buffer.length() && fill()) {
                    continue; // the delimiter may go on
                }
            }
            if (start < buffer.length()) {
                int from = start;
                while (matcher.find(from)) {
                    if (matcher.end() == buffer.length() && !ended) {
                        break;
                    }
                    if (matcher.end() > matcher.start() || matcher.start() > start) {
                        tokenStart = start;
                        tokenEnd = matcher.start();
                        return true;
                    }
                    from = matcher.end() + 1;
                    if (from > buffer.length()) {
                        break;
                    }
                }
            }
            if (!fill()) {
                if (start == buffer.length()) {
                    return false;
                }
                tokenStart = start;
                tokenEnd = buffer.length();
                return true;
            }
        }
    }

    private String token() {
        if (!findToken()) {
            throw new NoSuchElementException();
        }
        return buffer.substring(tokenStart, tokenEnd);
    }

    @Override
    public boolean hasNext() {
        return findToken();
    }

    @Override
    public String next() {
        String token = token();
        consume(tokenEnd);
        return token;
    }

    public boolean hasNext(String pattern) {
        return hasNext(Pattern.compile(pattern));
    }

    public boolean hasNext(Pattern pattern) {
        return findToken() && pattern.matcher(token()).matches();
    }

    public String next(String pattern) {
        return next(Pattern.compile(pattern));
    }

    public String next(Pattern pattern) {
        String token = token();
        if (!pattern.matcher(token).matches()) {
            throw new InputMismatchException();
        }
        consume(tokenEnd);
        return token;
    }

    /** End of the current line, without its separator; -1 if there is no line. */
    private int lineEnd() {
        ensureOpen();
        int at = 0;
        while (true) {
            for (; at < buffer.length(); at++) {
                char c = buffer.charAt(at);
                if (c == '\n' || c == '\r' || c == '\u2028' || c == '\u2029' || c == '\u0085') {
                    return at;
                }
            }
            if (!fill()) {
                return buffer.length() > 0 ? buffer.length() : -1;
            }
        }
    }

    public boolean hasNextLine() {
        return lineEnd() >= 0;
    }

    public String nextLine() {
        int end = lineEnd();
        if (end < 0) {
            throw new NoSuchElementException("No line found");
        }
        String line = buffer.substring(0, end);
        int next = end;
        if (next < buffer.length()) {
            next++;
            if (buffer.charAt(end) == '\r' && (next < buffer.length() || fill()) && buffer.charAt(next) == '\n') {
                next++;
            }
        }
        consume(next);
        return line;
    }

    private interface Parser<T> {
        T parse(String token);
    }

    private <T> boolean can(Parser<T> parser) {
        if (!findToken()) {
            return false;
        }
        try {
            parser.parse(token());
            return true;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private <T> T number(Parser<T> parser) {
        String token = token();
        try {
            T value = parser.parse(token);
            consume(tokenEnd);
            return value;
        } catch (NumberFormatException e) {
            throw new InputMismatchException("For input string: \"" + token + "\"");
        }
    }

    private static Boolean parseBoolean(String s) {
        if (!s.equalsIgnoreCase("true") && !s.equalsIgnoreCase("false")) {
            throw new NumberFormatException();
        }
        return s.equalsIgnoreCase("true");
    }

    public boolean hasNextInt() {
        return hasNextInt(radix);
    }

    public boolean hasNextInt(int radix) {
        return can(s -> Integer.parseInt(s, radix));
    }

    public int nextInt() {
        return nextInt(radix);
    }

    public int nextInt(int radix) {
        return number(s -> Integer.parseInt(s, radix));
    }

    public boolean hasNextLong() {
        return can(s -> Long.parseLong(s, radix));
    }

    public long nextLong() {
        return number(s -> Long.parseLong(s, radix));
    }

    public boolean hasNextShort() {
        return can(s -> Short.parseShort(s, radix));
    }

    public short nextShort() {
        return number(s -> Short.parseShort(s, radix));
    }

    public boolean hasNextByte() {
        return can(s -> Byte.parseByte(s, radix));
    }

    public byte nextByte() {
        return number(s -> Byte.parseByte(s, radix));
    }

    public boolean hasNextDouble() {
        return can(Double::parseDouble);
    }

    public double nextDouble() {
        return number(Double::parseDouble);
    }

    public boolean hasNextFloat() {
        return can(Float::parseFloat);
    }

    public float nextFloat() {
        return number(Float::parseFloat);
    }

    public boolean hasNextBoolean() {
        return can(Scanner::parseBoolean);
    }

    public boolean nextBoolean() {
        return number(Scanner::parseBoolean);
    }

    public boolean hasNextBigInteger() {
        return can(s -> new BigInteger(s, radix));
    }

    public BigInteger nextBigInteger() {
        return number(s -> new BigInteger(s, radix));
    }

    public boolean hasNextBigDecimal() {
        return can(BigDecimal::new);
    }

    public BigDecimal nextBigDecimal() {
        return number(BigDecimal::new);
    }

    /** First match in the current line; the scanner moves past it. */
    public String findInLine(String pattern) {
        return findInLine(Pattern.compile(pattern));
    }

    public String findInLine(Pattern pattern) {
        int end = lineEnd();
        if (end < 0) {
            return null;
        }
        Matcher matcher = pattern.matcher(buffer.substring(0, end));
        if (!matcher.find()) {
            return null;
        }
        consume(matcher.end());
        return matcher.group();
    }

    public Scanner skip(String pattern) {
        return skip(Pattern.compile(pattern));
    }

    public Scanner skip(Pattern pattern) {
        ensureOpen();
        if (buffer.length() == 0) {
            fill();
        }
        Matcher matcher = pattern.matcher(buffer);
        if (!matcher.lookingAt()) {
            throw new NoSuchElementException();
        }
        consume(matcher.end());
        return this;
    }

    public Stream<String> tokens() {
        List<String> tokens = new ArrayList<>();
        while (hasNext()) {
            tokens.add(next());
        }
        return tokens.stream();
    }

    public Pattern delimiter() {
        return delimiter != null ? delimiter : Pattern.compile("\\p{javaWhitespace}+");
    }

    public Scanner useDelimiter(String pattern) {
        return useDelimiter(Pattern.compile(pattern));
    }

    public Scanner useDelimiter(Pattern pattern) {
        delimiter = pattern;
        tokenEnd = -1;
        return this;
    }

    public Scanner useLocale(Locale locale) {
        return this;
    }

    public Locale locale() {
        return Locale.ROOT;
    }

    public int radix() {
        return radix;
    }

    public Scanner useRadix(int radix) {
        this.radix = radix;
        return this;
    }

    public IOException ioException() {
        return failure;
    }

    @Override
    public void close() {
        if (!closed) {
            closed = true;
            try {
                in.close();
            } catch (IOException e) {
                failure = e;
            }
        }
    }
}
