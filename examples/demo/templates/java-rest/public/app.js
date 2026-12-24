const form = document.querySelector('form');
const list = document.querySelector('ul');
const log = document.querySelector('pre');

async function api(method, path = '', body) {
  // A relative URL, so that it also works below the path of a preview.
  const response = await fetch(`api/books${path}`, { method, body: body && JSON.stringify(body) });
  const data = await response.json();
  log.textContent = `${method} /api/books${path} → ${response.status}\n${JSON.stringify(data, null, 2)}`;
  return data;
}

function row(book) {
  const item = document.createElement('li');
  const read = Object.assign(document.createElement('input'), { type: 'checkbox', checked: book.read });
  const label = document.createElement('label');
  const author = document.createElement('small');
  const remove = Object.assign(document.createElement('button'), { textContent: 'Remove' });
  author.textContent = book.author;
  label.append(read, book.title, author);
  read.onchange = () => change('PUT', book.id, { read: read.checked });
  remove.onclick = () => change('DELETE', book.id);
  item.append(label, remove);
  return item;
}

async function show() {
  const response = await fetch('api/books');
  list.replaceChildren(...(await response.json()).map(row));
}

async function change(method, id, body) {
  await api(method, `/${id}`, body);
  await show();
}

form.onsubmit = async (event) => {
  event.preventDefault();
  await api('POST', '', Object.fromEntries(new FormData(form)));
  form.reset();
  await show();
};

await show();
