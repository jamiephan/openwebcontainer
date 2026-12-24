import java.util.Arrays;

public class Sort {
    public static void main(String[] args) {
        int[] numbers = Arrays.stream(args).mapToInt(Integer::parseInt).toArray();
        Arrays.sort(numbers);
        System.out.println("java " + Arrays.toString(numbers));
    }
}
