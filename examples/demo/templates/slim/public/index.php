<?php

use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\Factory\AppFactory;

require __DIR__ . '/../vendor/autoload.php';

$app = AppFactory::create();
$app->addErrorMiddleware(true, true, true);

/** Render a file from templates/ into the response. */
function view(Response $response, string $template, array $data = []): Response
{
    extract($data);
    ob_start();
    require __DIR__ . "/../templates/$template.php";
    $response->getBody()->write(ob_get_clean());
    return $response;
}

$app->get('/', fn (Request $request, Response $response) => view($response, 'home', [
    'name' => $request->getQueryParams()['name'] ?? 'world',
]));

$app->get('/api/hello/{name}', function (Request $request, Response $response, array $args) {
    $response->getBody()->write(json_encode(['hello' => $args['name'], 'php' => PHP_VERSION]));
    return $response->withHeader('Content-Type', 'application/json');
});

$app->run();
