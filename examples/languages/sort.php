<?php
$numbers = json_decode(file_get_contents('data.json'))->numbers;
sort($numbers);
echo 'php ', json_encode($numbers), PHP_EOL;
