<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Laravel</title>
    {{-- Relative URLs: the preview serves the app under a path prefix. --}}
    <link rel="stylesheet" href="style.css">
</head>
<body>
<main>
    <h1>Laravel <span>{{ app()->version() }}</span></h1>
    <p class="lead">Blade, Eloquent and SQLite on PHP {{ PHP_VERSION }}, running in your browser.</p>

    @if (session('status'))
        <p class="status">{{ session('status') }}</p>
    @endif
    @error('body')
        <p class="status error">{{ $message }}</p>
    @enderror

    <form method="post" action="notes" class="add">
        @csrf
        <input name="body" placeholder="Write a note" maxlength="140" required autocomplete="off">
        <button>Add</button>
    </form>

    <ul>
        @forelse ($notes as $note)
            <li>
                <div>
                    {{ $note->body }}
                    <time>{{ $note->created_at->diffForHumans() }}</time>
                </div>
                <form method="post" action="notes/{{ $note->id }}">
                    @csrf
                    @method('DELETE')
                    <button class="delete" aria-label="Delete">&times;</button>
                </form>
            </li>
        @empty
            <li class="empty">No notes yet.</li>
        @endforelse
    </ul>

    <p class="foot">Edit <code>routes/web.php</code> and <code>resources/views/notes.blade.php</code>, then reload.</p>
</main>
</body>
</html>
