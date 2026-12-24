<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Kernel;
use Symfony\Component\Routing\Attribute\Route;

class TodoController extends AbstractController
{
    #[Route('/', name: 'todo_index', methods: ['GET'])]
    public function index(Request $request): Response
    {
        return $this->render('todo/index.html.twig', [
            'todos' => $request->getSession()->get('todos', []),
            'symfony_version' => Kernel::VERSION,
        ]);
    }

    #[Route('/add', name: 'todo_add', methods: ['POST'])]
    public function add(Request $request): Response
    {
        $title = trim($request->getPayload()->getString('title'));

        if ('' !== $title) {
            $session = $request->getSession();
            $session->set('todos', [...$session->get('todos', []), $title]);
            $this->addFlash('success', sprintf('Added "%s".', $title));
        }

        return $this->redirectToRoute('todo_index');
    }

    #[Route('/remove/{index<\d+>}', name: 'todo_remove', methods: ['POST'])]
    public function remove(int $index, Request $request): Response
    {
        $session = $request->getSession();
        $todos = $session->get('todos', []);
        unset($todos[$index]);
        $session->set('todos', array_values($todos));

        return $this->redirectToRoute('todo_index');
    }
}
