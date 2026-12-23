package java.security;

import java.io.ByteArrayOutputStream;
import owc.rt.Host;

/** MD5, SHA-1, SHA-256, SHA-384 and SHA-512, computed by the container's runtime. */
public class MessageDigest {
    private final String algorithm;
    private final ByteArrayOutputStream data = new ByteArrayOutputStream();

    protected MessageDigest(String algorithm) {
        this.algorithm = algorithm;
    }

    public static MessageDigest getInstance(String algorithm) throws NoSuchAlgorithmException {
        if (Host.digest(algorithm, new byte[0]) == null) {
            throw new NoSuchAlgorithmException(algorithm + " MessageDigest not available");
        }
        return new MessageDigest(algorithm);
    }

    public void update(byte input) {
        data.write(input);
    }

    public void update(byte[] input) {
        update(input, 0, input.length);
    }

    public void update(byte[] input, int offset, int length) {
        data.write(input, offset, length);
    }

    public byte[] digest() {
        byte[] result = Host.digest(algorithm, data.toByteArray());
        reset();
        return result;
    }

    public byte[] digest(byte[] input) {
        update(input);
        return digest();
    }

    public void reset() {
        data.reset();
    }

    public final String getAlgorithm() {
        return algorithm;
    }

    public final int getDigestLength() {
        return Host.digest(algorithm, new byte[0]).length;
    }

    public static boolean isEqual(byte[] a, byte[] b) {
        if (a == null || b == null || a.length != b.length) {
            return a == b;
        }
        int difference = 0;
        for (int i = 0; i < a.length; i++) {
            difference |= a[i] ^ b[i];
        }
        return difference == 0;
    }
}
