<?php
// `php -S host:port router.php`: run the router as the built-in server would. A router that returns
// false asks for the requested file to be served as usual, which the server does on seeing the header.
$_SERVER['SCRIPT_FILENAME'] = getenv('OWC_SCRIPT');
chdir(getenv('OWC_CWD'));
if ((require getenv('OWC_ROUTER')) === false) {
    header('X-Owc-Static: 1');
}
