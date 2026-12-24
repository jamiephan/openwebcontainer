<?php

use App\Models\Note;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Route;

Route::get('/', function () {
    return view('notes', ['notes' => Note::latest('id')->get()]);
});

Route::post('/notes', function (Request $request) {
    Note::create($request->validate(['body' => 'required|string|max:140']));

    return redirect('/')->with('status', 'Note added.');
});

Route::delete('/notes/{note}', function (Note $note) {
    $note->delete();

    return redirect('/')->with('status', 'Note deleted.');
});
